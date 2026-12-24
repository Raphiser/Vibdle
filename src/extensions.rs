pub(crate) mod managed;
pub(crate) mod network;
use crate::{
    Result,
    mcp::{self, Client, Config},
    transport::Check,
};
use managed::{Mode, Source};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Header {
    #[serde(default, rename = "disable-model-invocation")]
    manual: bool,
    name: String,
    description: String,
}
struct Skill {
    manual: bool,
    description: String,
    body: String,
}
struct Tool {
    manual: bool,
    confirm: bool,
    rest: Option<(Option<network::Connection>, String)>,
    server: String,
    name: String,
    description: String,
    schema: Value,
}

// One entry of mcp.json. Other programs write their own fields into the same
// format, so read each entry by itself and say which part is not supported.
fn file_config(entry: &Value) -> Result<Config> {
    const HELP: &str = "command, args, env와 allowedTools 형식을 확인하세요.";
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fields {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        allowed_tools: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    }
    let fields = entry.as_object().ok_or(HELP)?;
    if fields.contains_key("url") || fields.get("type").is_some_and(|kind| kind != "stdio") {
        return Err("원격 서버는 화면의 도구 및 스킬 관리에서 등록하세요.".into());
    }
    if let Some(name) = fields.keys().find(|name| {
        !["command", "args", "env", "allowedTools", "type", "disabled"].contains(&name.as_str())
    }) {
        let name: String = name.chars().filter(|c| !c.is_control()).take(40).collect();
        return Err(format!("지원하지 않는 항목 {name}을 지우세요."));
    }
    if fields.get("disabled").is_some_and(|v| !v.is_boolean()) {
        return Err("disabled는 true 또는 false로 적으세요.".into());
    }
    let config: Fields = serde_json::from_value(entry.clone()).map_err(|_| HELP)?;
    if config.allowed_tools.is_empty() {
        return Err("allowedTools에 사용할 도구 이름을 적으세요.".into());
    }
    Ok(Config {
        command: config.command,
        args: config.args,
        allowed_tools: config.allowed_tools,
        env: config.env,
    })
}

// The servers in mcp.json without the disabled ones. The outer error means that
// the file as a whole could not be used.
fn file_servers(root: &Path) -> Result<BTreeMap<String, Result<Config>>> {
    let file = root.join("mcp.json");
    if file
        .symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(BTreeMap::new());
    }
    let parse = || {
        let raw = read_file(&file, 262144)?;
        let data: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("JSON 형식 오류({}번째 줄).", e.line()))?;
        let servers = data["mcpServers"]
            .as_object()
            .ok_or("mcpServers 항목이 필요합니다.")?;
        if servers.len() > 16 {
            return Err("외부 MCP 서버는 16개까지 등록할 수 있습니다.".into());
        }
        Ok(servers
            .iter()
            .filter(|(_, entry)| entry["disabled"] != true)
            .map(|(name, entry)| (name.clone(), file_config(entry)))
            .collect())
    };
    parse().map_err(|reason: String| {
        format!(
            "mcp.json의 서버를 사용하지 못합니다. {reason} 다른 확장은 계속 사용합니다. 파일을 고친 뒤 다시 요청하세요: {}",
            file.display()
        )
    })
}

fn skill_folders(root: &Path) -> Vec<(String, PathBuf)> {
    fs::read_dir(root.join("skills"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .map(|entry| (compose(&entry.file_name().to_string_lossy()), entry.path()))
        .collect()
}

// Servers that recently did not start in time. Without a pause, every request
// would wait for the same server again. Listing the extensions tries them anew.
static SLOW: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());
const PAUSE: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct Registry {
    skills: BTreeMap<String, Skill>,
    tools: BTreeMap<String, Tool>,
    clients: BTreeMap<String, Mutex<Client>>,
    warnings: Vec<String>,
    root: PathBuf,
    skill_errors: usize,
    server_count: usize,
    // Names the user registered, including disabled and failed entries.
    known_skills: BTreeSet<String>,
    known_servers: BTreeSet<String>,
}

// A server to start. Processes and handshakes run side by side, and the results
// are registered in the original order.
enum Pending {
    Server(Start),
    Rest(network::Endpoint, Tool),
}
struct Start {
    id: String,
    server: managed::Server,
    env: BTreeMap<String, String>,
    allowed: Vec<String>,
    manual: bool,
    confirm: bool,
}
impl Start {
    fn open(
        &self,
        profile: &str,
        patience: Duration,
        check: &Check<'_>,
    ) -> Result<(Client, Vec<Value>)> {
        let mut client = self.server.connect(profile, &self.env, patience, check)?;
        let tools = client.list(check)?;
        Ok((client, tools))
    }
    // An optional server gets a short time to start. One that the user named,
    // or that is being listed, gets as long as a call.
    fn begin(
        &self,
        profile: &str,
        prompt: Option<&str>,
        check: &Check<'_>,
    ) -> Result<(Client, Vec<Value>)> {
        if prompt.is_none_or(|p| wanted(p, &self.id)) {
            return self.open(profile, mcp::TIMEOUT, check);
        }
        let key = json!([profile, self.id, self.server]).to_string();
        let slow = || SLOW.lock().unwrap_or_else(|e| e.into_inner());
        let limit = mcp::START.as_secs();
        let advice = format!(
            "{limit}초 안에 시작하지 않아 이번 요청에서 제외했습니다. @{}.도구이름으로 지정하면 더 기다립니다.",
            self.id
        );
        if slow()
            .get(&key)
            .is_some_and(|until| *until > Instant::now())
        {
            return Err(advice);
        }
        let result = self.open(profile, mcp::START, check);
        if result.as_ref().is_err_and(|e| e.contains("시간 초과")) {
            slow().insert(key, Instant::now() + PAUSE);
            return Err(advice);
        }
        result
    }
}

// macOS and archives may store "회의" as separate letters. Compare one form.
fn compose(name: &str) -> String {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
        .normalize(name)
        .into_owned()
}

// Korean attaches particles to a name without a space, as in "$brief로".
fn without_particle(word: &str) -> impl Iterator<Item = &str> {
    const PARTICLES: [&str; 34] = [
        "으로부터",
        "로부터",
        "에서는",
        "으로는",
        "으로만",
        "이라는",
        "에서",
        "에게",
        "까지",
        "부터",
        "으로",
        "이랑",
        "처럼",
        "보다",
        "하고",
        "이나",
        "로는",
        "로만",
        "라는",
        "만",
        "로",
        "은",
        "는",
        "이",
        "가",
        "을",
        "를",
        "의",
        "에",
        "도",
        "과",
        "와",
        "랑",
        "나",
    ];
    PARTICLES
        .iter()
        .filter_map(move |particle| word.strip_suffix(particle))
        .filter(|rest| !rest.is_empty())
}
const TRAILING: [char; 9] = [',', '.', '?', '!', ':', ';', ')', '"', '\''];

// Whether the prompt names a tool of this server.
fn wanted(prompt: &str, server: &str) -> bool {
    prompt
        .split_whitespace()
        .filter_map(|word| word.strip_prefix('@'))
        .any(|word| {
            compose(word)
                .strip_prefix(server)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
        })
}

fn valid(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.".contains(c))
}
fn read_file(path: &Path, limit: u64) -> Result<String> {
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= limit)
    {
        return Err("확장 파일 형식 또는 크기 오류".into());
    }
    fs::read_to_string(path).map_err(|_| "확장 파일 읽기 실패".into())
}

fn parse_import(source: &str) -> Result<Value> {
    let raw = source.replace("\r\n", "\n");
    let (header, body) = parse_skill(&raw)?;
    Ok(
        json!({"id":header.name,"description":header.description,"manual":header.manual,"body":body,"source":source}),
    )
}
fn parse_skill(raw: &str) -> Result<(Header, &str)> {
    let (yaml, body) = raw
        .trim_start_matches('\u{feff}')
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---\n"))
        .ok_or("SKILL.md 헤더 누락")?;
    let h = serde_yaml_ng::from_str(yaml).map_err(|_| "스킬 이름과 설명을 확인하세요.")?;
    Ok((h, body))
}
// Words that look like an explicit extension, before knowing what is registered.
pub fn tagged(prompt: &str) -> impl Iterator<Item = (char, &str)> {
    prompt.split_whitespace().filter_map(|word| {
        let word = word.trim_end_matches(TRAILING);
        let prefix = word.chars().next().filter(|c| matches!(c, '@' | '$'))?;
        let id = &word[1..];
        (valid(id) && id.starts_with(char::is_alphabetic) && (prefix == '$' || id.contains('.')))
            .then_some((prefix, id))
    })
}
impl Registry {
    fn registered(&self, prefix: char, id: &str) -> bool {
        match prefix {
            '$' => self.skills.contains_key(id) || self.known_skills.contains(id),
            _ => self.tools.contains_key(id) || self.known_servers.contains(id),
        }
    }
    // The registered name in a word of the prompt. An exact name wins over one
    // that is only found after leaving out a particle.
    fn resolve(&self, prefix: char, word: &str) -> Option<String> {
        let name = compose(word.trim_end_matches(TRAILING));
        if self.registered(prefix, &name) {
            return Some(name);
        }
        without_particle(&name)
            .filter(|rest| self.registered(prefix, rest))
            .max_by_key(|rest| rest.len())
            .map(str::to_owned)
    }
    fn requested(&self, prompt: &str, prefix: char, id: &str) -> bool {
        prompt
            .split_whitespace()
            .filter_map(|word| word.strip_prefix(prefix))
            .any(|word| self.resolve(prefix, word).as_deref() == Some(id))
    }
    // "$HOME" or "@name.surname" is ordinary text. Only a registered name is
    // an instruction to use it, even if it is turned off or failed to start.
    pub fn designated(&self, prompt: &str) -> impl Iterator<Item = (char, String)> {
        tagged(prompt).filter_map(|(prefix, word)| {
            let name = self.resolve(prefix, word).or_else(|| {
                word.split_once('.')
                    .is_some_and(|(server, _)| {
                        prefix == '@' && self.known_servers.contains(&compose(server))
                    })
                    .then(|| compose(word))
            })?;
            Some((prefix, name))
        })
    }
    pub fn check_selection(&self, id: &str, prompt: &str) -> Result<()> {
        self.instructions(id)?;
        if id == "vibdle-core" || (self.skills[id].manual && !self.requested(prompt, '$', id)) {
            return Err(format!("스킬 {id}은 자동 선택할 수 없습니다."));
        }
        Ok(())
    }
    pub fn diagnostics(&self) -> (usize, usize, usize, usize, usize) {
        (
            self.skills.len(),
            self.skill_errors,
            self.clients.len(),
            self.server_count,
            self.tools.len(),
        )
    }
    pub fn builtin() -> Result<Self> {
        let mut reg = Self::default();
        reg.skill(
            "vibdle-core",
            include_str!("../skills/vibdle-core/SKILL.md"),
        )?;
        reg.skill("brief", include_str!("../skills/brief/SKILL.md"))?;
        Ok(reg)
    }
    // With a prompt, start only what this request may use. Without one, start
    // everything for a listing. A broken file or entry becomes a warning, so it
    // never blocks requests that do not need it.
    pub fn load(profile: &str, prompt: Option<&str>, check: &Check<'_>) -> Result<Self> {
        check()?;
        let root = crate::model_state::profile_dir(profile)?;
        let mut reg = Self::builtin()?;
        reg.root = root;
        for (name, path) in skill_folders(&reg.root) {
            reg.known_skills.insert(name.clone());
            if let Err(e) =
                read_file(&path.join("SKILL.md"), 65536).and_then(|raw| reg.skill(&name, &raw))
            {
                reg.skill_errors += 1;
                reg.warnings.push(format!("{name} · {e}"));
            }
        }
        let mut servers = BTreeMap::new();
        match file_servers(&reg.root) {
            Ok(found) => {
                for (name, config) in found {
                    match config {
                        _ if name == "stats" => reg
                            .warnings
                            .push("stats · 내장 이름이라 mcp.json의 서버를 제외했습니다.".into()),
                        Ok(config) => {
                            servers.insert(name, config);
                        }
                        Err(error) => {
                            reg.known_servers.insert(name.clone());
                            reg.warnings.push(format!("{name} · {error}"));
                        }
                    }
                }
            }
            Err(message) => reg.warnings.push(message),
        }
        servers.insert(
            "stats".into(),
            Config {
                command: env::current_exe()
                    .map_err(|_| "실행 경로 확인 실패")?
                    .to_string_lossy()
                    .into_owned(),
                args: vec!["mcp-stats".into()],
                allowed_tools: vec!["summary".into()],
                env: BTreeMap::new(),
            },
        );
        reg.server_count = servers.len();
        reg.known_servers.extend(servers.keys().cloned());
        let mut starts = Vec::new();
        for (name, config) in servers {
            match Self::local(name.clone(), config) {
                Ok(start) => starts.push(start),
                Err(error) => reg.warnings.push(format!("{name} · {error}")),
            }
        }
        let managed = managed::read(&reg.root).unwrap_or_else(|message| {
            reg.warnings.push(message);
            Default::default()
        });
        let mut rest = Vec::new();
        for (id, entry) in managed.entries {
            match entry.source {
                Source::Skill { .. } => reg.known_skills.insert(id.clone()),
                Source::Mcp { .. } => reg.known_servers.insert(id.clone()),
                Source::Rest { .. } => reg.known_servers.insert(format!("rest.{id}")),
            };
            if entry.mode == Mode::Off {
                continue;
            }
            match reg.add(&id, entry, &starts) {
                Ok(Some(Pending::Server(start))) => starts.push(start),
                Ok(Some(Pending::Rest(endpoint, tool))) => rest.push((endpoint, tool)),
                Ok(None) => {}
                Err(error) => reg.warnings.push(format!("{id} · {error}")),
            }
        }
        if prompt.is_none() {
            SLOW.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        starts.retain(|start| !start.manual || prompt.is_none_or(|p| wanted(p, &start.id)));
        let failed = || "MCP 통신 초기화 실패".to_owned();
        let (opened, connected) = thread::scope(|scope| {
            let servers: Vec<_> = starts
                .iter()
                .map(|start| scope.spawn(|| start.begin(profile, prompt, check)))
                .collect();
            let endpoints: Vec<_> = rest
                .iter()
                .map(|(endpoint, _)| scope.spawn(|| endpoint.connect(profile, check)))
                .collect();
            (
                servers
                    .into_iter()
                    .map(|h| h.join().unwrap_or_else(|_| Err(failed())))
                    .collect::<Vec<_>>(),
                endpoints
                    .into_iter()
                    .map(|h| h.join().unwrap_or_else(|_| Err(failed())))
                    .collect::<Vec<_>>(),
            )
        });
        check()?;
        for (start, result) in starts.into_iter().zip(opened) {
            match result {
                Ok((client, tools)) => reg.register(start, client, &tools),
                Err(error) => reg.warnings.push(format!("{} · {error}", start.id)),
            }
        }
        for ((_, mut tool), result) in rest.into_iter().zip(connected) {
            match result {
                Ok(connection) => {
                    tool.rest.as_mut().unwrap().0 = Some(connection);
                    reg.tools.insert(format!("rest.{}", tool.name), tool);
                }
                Err(error) => reg.warnings.push(format!("{} · {error}", tool.name)),
            }
        }
        Ok(reg)
    }
    fn add(
        &mut self,
        id: &str,
        entry: managed::Entry,
        starts: &[Start],
    ) -> Result<Option<Pending>> {
        if id != entry.id || !valid(id) {
            return Err("항목 이름 오류".into());
        }
        let manual = entry.mode == Mode::Manual;
        match entry.source {
            Source::Skill { source } => {
                if let Err(e) = self.skill(id, &source) {
                    self.skill_errors += 1;
                    return Err(e);
                }
                self.skills.get_mut(id).unwrap().manual |= manual;
                Ok(None)
            }
            Source::Mcp {
                server,
                allowed_tools,
                confirm,
            } => {
                if starts.iter().any(|s| s.id == id) || id == "rest" || self.server_count >= 17 {
                    return Err("MCP 서버 이름 중복 또는 서버 16개 초과".into());
                }
                self.server_count += 1;
                Ok(Some(Pending::Server(Start {
                    id: id.into(),
                    server,
                    env: BTreeMap::new(),
                    allowed: allowed_tools,
                    manual,
                    confirm,
                })))
            }
            Source::Rest {
                endpoint,
                method,
                description,
                schema,
                confirm,
            } => Ok(Some(Pending::Rest(
                endpoint,
                Tool {
                    manual,
                    confirm: confirm || method != "GET",
                    server: "rest".into(),
                    name: id.into(),
                    rest: Some((None, method)),
                    description,
                    schema,
                },
            ))),
        }
    }
    fn skill(&mut self, folder: &str, source: &str) -> Result<()> {
        let raw = source.replace("\r\n", "\n");
        let (mut h, body) = parse_skill(&raw)?;
        h.name = compose(&h.name);
        if h.name != folder
            || !valid(folder)
            || self.skills.contains_key(folder)
            || body.trim().is_empty()
            || h.description.trim().is_empty()
            || h.description.len() > 4096
        {
            return Err("스킬 폴더명, 이름 중복 또는 본문 확인 필요".into());
        }
        self.skills.insert(
            h.name,
            Skill {
                manual: h.manual,
                description: h.description,
                body: body.trim().to_owned(),
            },
        );
        Ok(())
    }
    fn local(id: String, config: Config) -> Result<Start> {
        if !valid(&id)
            || id.contains('.')
            || config.allowed_tools.is_empty()
            || !Path::new(&config.command).is_absolute()
        {
            return Err("서버 이름, 실행 파일 절대 경로와 allowedTools를 확인하세요.".into());
        }
        Ok(Start {
            id,
            server: managed::Server::Stdio {
                command: config.command,
                args: config.args,
            },
            env: config.env,
            allowed: config.allowed_tools,
            manual: false,
            confirm: false,
        })
    }
    fn register(&mut self, start: Start, client: Client, tools: &[Value]) {
        let Start {
            id: server,
            allowed,
            manual,
            confirm,
            ..
        } = start;
        for name in &allowed {
            let Some(t) = tools
                .iter()
                .find(|v| v["name"] == *name && valid(name) && v["inputSchema"].is_object())
            else {
                self.warnings
                    .push(format!("{server}.{name} · 등록된 도구를 찾을 수 없습니다."));
                continue;
            };
            self.tools.insert(
                format!("{server}.{name}"),
                Tool {
                    manual,
                    confirm: confirm || t["annotations"]["destructiveHint"] == true,
                    rest: None,
                    server: server.clone(),
                    name: name.clone(),
                    description: t["description"]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(512)
                        .collect(),
                    schema: t["inputSchema"].clone(),
                },
            );
        }
        self.clients.insert(server, Mutex::new(client));
    }
    pub fn catalog(&self, prompt: Option<&str>) -> Value {
        let tools = self
            .tools
            .iter()
            .filter(|(id, t)| !t.manual || prompt.is_none_or(|p| self.requested(p, '@', id)))
            .map(|(id, t)| {
                json!({
                    "id":id, "description":t.description, "inputSchema":t.schema,
                    "manual":t.manual, "confirm":t.confirm,
                    "selected":prompt.is_some_and(|p| self.requested(p,'@',id))
                })
            })
            .collect::<Vec<_>>();
        let skills = self
            .skills
            .iter()
            .filter(|(id, s)| {
                id.as_str() != "vibdle-core"
                    && (!s.manual || prompt.is_none_or(|p| self.requested(p, '$', id)))
            })
            .map(|(id, s)| {
                json!({
                    "id":id,"description":s.description,"manual":s.manual,
                    "selected":prompt.is_some_and(|p| self.requested(p,'$',id))
                })
            })
            .collect::<Vec<_>>();
        json!({"tools":tools,"skills":skills})
    }
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }
    pub fn info(&self) -> Value {
        let mut info = self.catalog(None);
        info["defaultSkill"] =
            json!({"id":"vibdle-core","description":self.skills["vibdle-core"].description});
        info["warnings"] = json!(self.warnings);
        info["directory"] = json!(self.root.to_string_lossy());
        info
    }
    pub fn instructions(&self, id: &str) -> Result<&str> {
        self.skills
            .get(id)
            .map(|s| s.body.as_str())
            .ok_or("등록되지 않은 스킬입니다.".into())
    }
    pub fn check_tool(&self, id: &str, prompt: &str, args: &Value) -> Result<()> {
        self.validate(id, args)?;
        if self.tools[id].manual && !self.requested(prompt, '@', id) {
            return Err(format!("{id}은 직접 지정 전용 도구입니다."));
        }
        Ok(())
    }
    pub fn approval(&self, id: &str, args: &Value, force: bool) -> Option<Value> {
        let tool = self.tools.get(id)?;
        let target = tool
            .rest
            .as_ref()
            .and_then(|(c, m)| Some(format!("{m} {}", c.as_ref()?.url)));
        (tool.confirm || force).then(
            || json!({"tool":id,"target":target,"arguments":args,"description":tool.description}),
        )
    }
    pub fn validate(&self, id: &str, args: &Value) -> Result<()> {
        let tool = self.tools.get(id).ok_or("허용되지 않은 도구입니다.")?;
        let schema =
            jsonschema::validator_for(&tool.schema).map_err(|_| "도구 입력 스키마 오류")?;
        if tool.rest.as_ref().is_some_and(|(_, m)| m == "GET")
            && args.as_object().is_some_and(|fields| {
                fields
                    .values()
                    .any(|v| v.is_array() || v.is_object() || v.is_null())
            })
        {
            return Err("GET 쿼리는 문자열, 숫자와 boolean만 지원합니다.".into());
        }
        if !args.is_object() || !schema.is_valid(args) {
            return Err("도구 인수가 입력 스키마와 일치하지 않습니다.".into());
        }
        Ok(())
    }
    pub fn call(&self, id: &str, args: &Value, check: &Check<'_>) -> Result<Value> {
        self.validate(id, args)?;
        let tool = &self.tools[id];
        if let Some((conn, method)) = &tool.rest {
            let conn = conn.as_ref().ok_or("HTTP 초기화 실패")?;
            return conn.rest(method, args, check);
        }
        self.clients[&tool.server]
            .lock()
            .map_err(|_| "MCP 세션 오류")?
            .call(&tool.name, args, check)
    }
}

// Say goodbye to every server at once. Each may take a moment to end.
impl Drop for Registry {
    fn drop(&mut self) {
        let clients = std::mem::take(&mut self.clients);
        thread::scope(|scope| {
            for client in clients.into_values() {
                scope.spawn(move || drop(client));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_skills_are_hidden_and_cannot_be_selected_implicitly() {
        let mut registry = Registry::default();
        registry.skill("manual","---\nname: manual\ndescription: optional\ndisable-model-invocation: true\n---\nOnly when named").unwrap();
        assert_eq!(registry.catalog(Some("auto"))["skills"], json!([]));
        assert!(registry.check_selection("manual", "auto").is_err());
        assert_eq!(
            registry.catalog(Some("$manual check"))["skills"][0]["id"],
            "manual"
        );
        assert!(registry.check_selection("manual", "$manual check").is_ok());
    }
    #[test]
    fn skill_body_only_loaded_on_selection() {
        let mut reg = Registry::default();
        reg.skill(
            "test",
            "---\nname: test\ndescription: >\n  test description\n---\nPRIVATE BODY",
        )
        .unwrap();
        assert!(!reg.catalog(None).to_string().contains("PRIVATE BODY"));
        assert_eq!(reg.instructions("test").unwrap(), "PRIVATE BODY");
        assert!(reg.instructions("../test").is_err());
        assert!(reg.call("unlisted", &json!({}), &|| Ok(())).is_err());
    }

    #[test]
    fn a_particle_after_a_registered_name_is_left_out() {
        let mut registry = Registry::builtin().unwrap();
        for name in ["회의", "회의로"] {
            let source = format!("---\nname: {name}\ndescription: 설명\n---\n본문");
            registry.skill(name, &source).unwrap();
        }
        registry.known_servers.insert("stats".into());
        for name in ["summary", "sum"] {
            registry.tools.insert(
                format!("stats.{name}"),
                Tool {
                    manual: true,
                    confirm: false,
                    rest: None,
                    server: "stats".into(),
                    name: name.into(),
                    description: String::new(),
                    schema: json!({"type":"object"}),
                },
            );
        }
        for (prompt, expected) in [
            ("@stats.summary로 계산해 줘", "stats.summary"),
            ("@stats.summary를, 써 줘", "stats.summary"),
            ("@stats.summary으로만 계산", "stats.summary"),
            ("요약은 $brief로 해 줘", "brief"),
            ("$brief?", "brief"),
            // An exact name wins over the same name with a particle.
            ("$회의로 정리", "회의로"),
            ("$회의에서 정리", "회의"),
            ("@stats.sum은?", "stats.sum"),
        ] {
            let named: Vec<_> = registry.designated(prompt).map(|(_, name)| name).collect();
            assert_eq!(named, [expected], "{prompt}");
        }
        let args = json!({});
        assert!(
            registry
                .check_tool("stats.summary", "@stats.summary로 계산", &args)
                .is_ok()
        );
        assert!(
            registry
                .check_tool("stats.sum", "@stats.summary로 계산", &args)
                .is_err()
        );
        assert_eq!(
            registry.catalog(Some("@stats.summary로 계산"))["tools"][0]["selected"],
            true
        );
        for text in ["$HOME은 어디야", "@john.doe에게 메일", "$briefing", "5$로"] {
            assert_eq!(registry.designated(text).count(), 0, "{text}");
        }
        // A tool of a known server that does not exist is reported, not ignored.
        assert_eq!(registry.designated("@stats.none로 계산").count(), 1);
        assert!(wanted("@stats.summary로 계산", "stats"));
        assert!(!wanted("@statsx.summary로 계산", "stats"));
    }

    #[cfg(unix)]
    #[test]
    fn only_allowed_tools_with_matching_arguments_can_run() {
        let mut registry = Registry::default();
        let tools = r#"{"name":"run","inputSchema":{"type":"object","properties":{"day":{"type":"integer"}},"required":["day"]}},{"name":"other","inputSchema":{"type":"object"}}"#;
        let start =
            Registry::local("srv".into(), crate::mcp::tests::script(tools, "true")).unwrap();
        let (client, found) = start.open("local", mcp::START, &|| Ok(())).unwrap();
        assert_eq!(found.len(), 2);
        registry.register(start, client, &found);
        assert_eq!(registry.tools.keys().collect::<Vec<_>>(), ["srv.run"]);
        assert!(registry.validate("srv.other", &json!({})).is_err());
        assert!(registry.validate("srv.run", &json!({"day":7})).is_ok());
        for args in [json!({}), json!({"day":"7"}), json!([7]), Value::Null] {
            assert!(registry.validate("srv.run", &args).is_err(), "{args}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn destructive_tools_always_need_approval() {
        let mut registry = Registry::default();
        for (id, hint) in [("danger", "true"), ("safe", "false")] {
            let tool = format!(
                r#"{{"name":"run","inputSchema":{{"type":"object"}},"annotations":{{"destructiveHint":{hint}}}}}"#
            );
            let config = crate::mcp::tests::script(&tool, "true");
            let start = Registry::local(id.into(), config).unwrap();
            let (client, tools) = start.open("local", mcp::START, &|| Ok(())).unwrap();
            registry.register(start, client, &tools);
        }
        let ask = |id: &str| registry.approval(id, &json!({}), false);
        assert_eq!(ask("danger.run").unwrap()["tool"], "danger.run");
        assert!(ask("safe.run").is_none());
        // Attachments and guided steps ask even for a harmless tool.
        assert!(registry.approval("safe.run", &json!({}), true).is_some());
    }
    #[test]
    fn names_match_in_either_unicode_form() {
        let separate = "\u{1112}\u{116c}\u{110b}\u{1174}";
        assert_eq!(compose(separate), "회의");
        let mut registry = Registry::default();
        let source = format!("---\nname: {separate}\ndescription: 회의록\n---\n본문");
        registry.skill("회의", &source).unwrap();
        assert!(registry.check_selection("회의", "$회의 정리").is_ok());
        assert_eq!(registry.designated("$회의 정리").count(), 1);
    }
}
