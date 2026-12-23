pub(crate) mod managed;
pub(crate) mod network;
use crate::{
    Result,
    mcp::{Client, Config},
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
    rest: Option<(network::Connection, String)>,
    server: String,
    name: String,
    description: String,
    schema: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileConfig {
    mcp_servers: BTreeMap<String, Config>,
}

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
struct Start {
    id: String,
    server: managed::Server,
    env: BTreeMap<String, String>,
    allowed: Vec<String>,
    manual: bool,
    confirm: bool,
}
impl Start {
    fn open(&self, profile: &str, check: &Check<'_>) -> Result<(Client, Vec<Value>)> {
        let mut client = self.server.connect(profile, &self.env, check)?;
        let tools = client.list(check)?;
        Ok((client, tools))
    }
}

// macOS and archives may store "회의" as separate letters. Compare one form.
fn compose(name: &str) -> String {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
        .normalize(name)
        .into_owned()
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
fn requested(prompt: &str, prefix: char, id: &str) -> bool {
    prompt
        .split_whitespace()
        .filter_map(|w| w.trim_end_matches([',', '.']).strip_prefix(prefix))
        .any(|name| name == id || compose(name) == id)
}
// Words that look like an explicit extension, before knowing what is registered.
pub fn tagged(prompt: &str) -> impl Iterator<Item = (char, &str)> {
    prompt.split_whitespace().filter_map(|word| {
        let word = word.trim_end_matches([',', '.']);
        let prefix = word.chars().next().filter(|c| matches!(c, '@' | '$'))?;
        let id = &word[1..];
        (valid(id) && id.starts_with(char::is_alphabetic) && (prefix == '$' || id.contains('.')))
            .then_some((prefix, id))
    })
}
impl Registry {
    // "$HOME" or "@name.surname" is ordinary text. Only a registered name is
    // an instruction to use it, even if it is turned off or failed to start.
    pub fn designated<'a>(&'a self, prompt: &'a str) -> impl Iterator<Item = (char, &'a str)> {
        tagged(prompt).filter(|(prefix, id)| match prefix {
            '$' => self.skills.contains_key(*id) || self.known_skills.contains(*id),
            _ => {
                self.tools.contains_key(*id)
                    || self.known_servers.contains(*id)
                    || id
                        .split_once('.')
                        .is_some_and(|(server, _)| self.known_servers.contains(server))
            }
        })
    }
    pub fn check_selection(&self, id: &str, prompt: &str) -> Result<()> {
        self.instructions(id)?;
        if id == "vibdle-core" || (self.skills[id].manual && !requested(prompt, '$', id)) {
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
    pub fn load(profile: &str, check: &Check<'_>) -> Result<Self> {
        check()?;
        let root = crate::model_state::profile_dir(profile)?;
        let mut reg = Self::builtin()?;
        reg.root = root;
        let dir = reg.root.join("skills");
        if dir.exists() {
            for entry in fs::read_dir(dir)
                .map_err(|_| "스킬 디렉터리 읽기 실패")?
                .flatten()
            {
                if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let name = compose(&entry.file_name().to_string_lossy());
                reg.known_skills.insert(name.clone());
                if let Err(e) = read_file(&entry.path().join("SKILL.md"), 65536)
                    .and_then(|raw| reg.skill(&name, &raw))
                {
                    reg.skill_errors += 1;
                    reg.warnings.push(format!("{name} · {e}"));
                }
            }
        }
        let file = reg.root.join("mcp.json");
        let mut servers = if file.exists() {
            serde_json::from_str::<FileConfig>(&read_file(&file, 262144)?)
                .map_err(|_| "mcp.json 형식과 allowedTools를 확인하세요.")?
                .mcp_servers
        } else {
            BTreeMap::new()
        };
        if servers.len() > 16 || servers.contains_key("stats") {
            return Err("외부 MCP 서버는 16개까지 등록할 수 있고 stats는 내장 이름입니다.".into());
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
        for (id, entry) in managed::read(&reg.root)?.entries {
            match entry.source {
                Source::Skill { .. } => reg.known_skills.insert(id.clone()),
                Source::Mcp { .. } => reg.known_servers.insert(id.clone()),
                Source::Rest { .. } => reg.known_servers.insert(format!("rest.{id}")),
            };
            if entry.mode == Mode::Off {
                continue;
            }
            match reg.add(profile, &id, entry, &starts) {
                Ok(start) => starts.extend(start),
                Err(error) => reg.warnings.push(format!("{id} · {error}")),
            }
        }
        let opened = thread::scope(|scope| {
            let handles: Vec<_> = starts
                .iter()
                .map(|start| scope.spawn(|| start.open(profile, check)))
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err("MCP 통신 초기화 실패".into()))
                })
                .collect::<Vec<_>>()
        });
        check()?;
        for (start, result) in starts.into_iter().zip(opened) {
            match result {
                Ok((client, tools)) => reg.register(start, client, &tools),
                Err(error) => reg.warnings.push(format!("{} · {error}", start.id)),
            }
        }
        Ok(reg)
    }
    fn add(
        &mut self,
        profile: &str,
        id: &str,
        entry: managed::Entry,
        starts: &[Start],
    ) -> Result<Option<Start>> {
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
                return Ok(Some(Start {
                    id: id.into(),
                    server,
                    env: BTreeMap::new(),
                    allowed: allowed_tools,
                    manual,
                    confirm,
                }));
            }
            Source::Rest {
                endpoint,
                method,
                description,
                schema,
                confirm,
            } => {
                let key = format!("rest.{id}");
                if self.tools.contains_key(&key) {
                    return Err("도구 이름 중복".into());
                }
                self.tools.insert(
                    key,
                    Tool {
                        manual,
                        confirm: confirm || method != "GET",
                        server: "rest".into(),
                        name: id.into(),
                        rest: Some((endpoint.connect(profile)?, method)),
                        description,
                        schema,
                    },
                );
            }
        }
        Ok(None)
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
            .filter(|(id, t)| !t.manual || prompt.is_none_or(|p| requested(p, '@', id)))
            .map(|(id, t)| {
                json!({
                    "id":id, "description":t.description, "inputSchema":t.schema,
                    "manual":t.manual, "confirm":t.confirm,
                    "selected":prompt.is_some_and(|p| requested(p,'@',id))
                })
            })
            .collect::<Vec<_>>();
        let skills = self
            .skills
            .iter()
            .filter(|(id, s)| {
                id.as_str() != "vibdle-core"
                    && (!s.manual || prompt.is_none_or(|p| requested(p, '$', id)))
            })
            .map(|(id, s)| {
                json!({
                    "id":id,"description":s.description,"manual":s.manual,
                    "selected":prompt.is_some_and(|p|requested(p,'$',id))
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
        if self.tools[id].manual && !requested(prompt, '@', id) {
            return Err(format!("{id}은 직접 지정 전용 도구입니다."));
        }
        Ok(())
    }
    pub fn approval(&self, id: &str, args: &Value, force: bool) -> Option<Value> {
        let tool = self.tools.get(id)?;
        let target = tool.rest.as_ref().map(|(c, m)| format!("{m} {}", c.url));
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
            return conn.rest(method, args, check);
        }
        self.clients[&tool.server]
            .lock()
            .map_err(|_| "MCP 세션 오류")?
            .call(&tool.name, args, check)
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
            let (client, tools) = start.open("local", &|| Ok(())).unwrap();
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
