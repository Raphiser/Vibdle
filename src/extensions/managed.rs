use super::{
    Registry, file_servers,
    network::{self, Endpoint},
    read_file, valid,
};
use crate::{
    Result,
    mcp::{self, Client, Config},
    model_state,
    transport::Check,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, time::Duration};

const FILE: &str = "extensions-v1.json";
const MAX: u64 = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(crate) struct Store {
    revision: u64,
    pub entries: BTreeMap<String, Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: String,
    pub mode: Mode,
    #[serde(flatten)]
    pub source: Source,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Auto,
    Manual,
    Off,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Source {
    Skill {
        source: String,
    },
    Mcp {
        server: Server,
        allowed_tools: Vec<String>,
        confirm: bool,
    },
    Rest {
        endpoint: Endpoint,
        method: String,
        description: String,
        schema: Value,
        confirm: bool,
    },
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Server {
    Stdio { command: String, args: Vec<String> },
    Http { endpoint: Endpoint },
}
impl Server {
    pub fn connect(
        &self,
        profile: &str,
        env: &BTreeMap<String, String>,
        patience: Duration,
        check: &Check<'_>,
    ) -> Result<Client> {
        match self {
            Self::Stdio { command, args } => {
                if !Path::new(command).is_absolute()
                    || args.len() > 128
                    || args.iter().any(|v| v.contains('\0'))
                {
                    return Err("MCP 실행 파일의 절대 경로와 인수를 확인하세요.".into());
                }
                Client::connect(
                    &Config {
                        command: command.clone(),
                        args: args.clone(),
                        allowed_tools: vec![],
                        env: env.clone(),
                    },
                    patience,
                    check,
                )
            }
            Self::Http { endpoint } => {
                Client::remote(endpoint.connect(profile, check)?, patience, check)
            }
        }
    }
}

impl Entry {
    fn validate(&self, profile: &str, root: &Path) -> Result<()> {
        let id = self.id.as_str();
        if !valid(id)
            || !id.starts_with(char::is_alphabetic)
            || id.contains('.')
            || matches!(id, "stats" | "rest" | "brief" | "vibdle-core")
            || root.join("skills").join(id).exists()
        {
            return Err("이름은 문자로 시작하고 문자, 숫자, -와 _만 사용하세요. 기존 이름과 내장 이름은 사용할 수 없습니다.".into());
        }
        // An unreadable mcp.json registers nothing, so no name can clash with it.
        if file_servers(root).is_ok_and(|servers| servers.contains_key(id)) {
            return Err("이미 파일로 등록한 서버 이름입니다.".into());
        }
        match &self.source {
            Source::Skill { source } => {
                if source.len() > 65536 {
                    return Err("스킬은 64 KiB 이하만 지원합니다.".into());
                }
                Registry::default().skill(id, source)?;
            }
            Source::Mcp {
                server,
                allowed_tools,
                ..
            } => {
                if allowed_tools.is_empty()
                    || allowed_tools.len() > 128
                    || allowed_tools.iter().any(|n| !valid(n))
                {
                    return Err("허용할 MCP 도구를 1~128개 선택하세요.".into());
                }
                match server {
                    Server::Stdio { command, args }
                        if !Path::new(command).is_absolute() || args.len() > 128 =>
                    {
                        return Err("MCP 실행 경로와 인수 확인 필요".into());
                    }
                    Server::Http { endpoint } => {
                        endpoint.connect(profile, &|| Ok(()))?;
                    }
                    _ => {}
                }
            }
            Source::Rest {
                method,
                description,
                schema,
                endpoint,
                ..
            } => {
                if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
                    || description.trim().is_empty()
                    || description.len() > 2048
                {
                    return Err("HTTP 메서드와 용도 설명을 확인하세요.".into());
                }
                if schema["type"] != "object"
                    || !schema["properties"].is_object()
                    || schema["additionalProperties"] != false
                    || jsonschema::validator_for(schema).is_err()
                {
                    return Err("입력 스키마는 type이 object이고 properties와 additionalProperties=false가 필요합니다.".into());
                }
                endpoint.connect(profile, &|| Ok(()))?;
            }
        }
        Ok(())
    }
}

pub(crate) fn read(root: &Path) -> Result<Store> {
    let file = root.join(FILE);
    if !file.try_exists().map_err(|_| "확장 설정 접근 실패")? {
        return Ok(Store::default());
    }
    read_file(&file, MAX)
        .and_then(|raw| {
            serde_json::from_str(&raw).map_err(|_| "JSON 형식이 올바르지 않습니다.".into())
        })
        .map_err(|reason| {
            format!(
                "화면에서 등록한 확장 설정을 읽지 못해 제외했습니다. {reason} 원본 파일은 그대로 있습니다: {} · 파일을 고치거나 확장을 새로 등록하세요. 새로 등록해도 원본은 같은 폴더에 보관합니다.",
                file.display()
            )
        })
}

// Never write over settings that could not be read.
fn keep_damaged(root: &Path) -> Result<Store> {
    let time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    fs::rename(
        root.join(FILE),
        root.join(format!("extensions-v1.damaged-{time}.json")),
    )
    .map_err(|_| "손상된 확장 설정을 보관하지 못해 저장하지 않았습니다.")?;
    Ok(Store::default())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Change {
    Add {
        revision: u64,
        entry: Entry,
    },
    Edit {
        revision: u64,
        entry: Entry,
    },
    Remove {
        revision: u64,
        id: String,
    },
    Mode {
        revision: u64,
        id: String,
        mode: Mode,
    },
    Discover {
        server: Server,
    },
    Import {
        endpoint: Endpoint,
    },
    Parse {
        source: String,
    },
    Test {
        endpoint: Endpoint,
    },
}
pub fn manage(profile: &str, change: Option<Change>) -> Result<Value> {
    let root = model_state::profile_dir(profile)?;
    let check: &Check<'_> = &|| Ok(());
    let Some(change) = change else {
        let (store, damaged) = match read(&root) {
            Ok(store) => (store, None),
            Err(message) => (Store::default(), Some(message)),
        };
        let mut view = json!(store);
        if let Some(message) = damaged {
            view["settingsError"] = json!(message);
        }
        for (id, entry) in store.entries {
            if let Source::Skill { source } = entry.source {
                // Show a skill that no longer parses, so it can be repaired.
                let mut detail = super::parse_import(&source).unwrap_or_else(|error| {
                    json!({"id":id,"description":"","manual":false,"body":source,"error":error})
                });
                detail.as_object_mut().unwrap().remove("source");
                view["entries"][&id]["skill"] = detail;
            }
        }
        return Ok(view);
    };
    let revision = match &change {
        Change::Parse { source } => return super::parse_import(source),
        Change::Import { endpoint } => {
            let conn = endpoint.connect(profile, &|| Ok(()))?;
            let raw = network::body(conn.send(conn.request(reqwest::Method::GET), check)?, 65536)?;
            let source = match serde_json::from_str::<Value>(&raw) {
                Ok(v) => v["source"]
                    .as_str()
                    .ok_or("JSON 응답은 source에 SKILL.md 원문이 필요합니다.")?
                    .to_owned(),
                Err(_) => raw,
            };
            return super::parse_import(&source);
        }
        Change::Test { endpoint } => {
            let conn = endpoint.connect(profile, &|| Ok(()))?;
            let res = conn
                .probe(conn.request(reqwest::Method::HEAD), check)
                .map_err(|_| "연결 실패")?;
            return Ok(json!({"status":res.status().as_u16()}));
        }
        Change::Discover { server } => {
            let tools = server.connect(profile, &BTreeMap::new(), mcp::TIMEOUT, check)?.list(check)?.into_iter()
                .filter(|t| t["name"].as_str().is_some_and(valid) && t["inputSchema"].is_object())
                .map(|t| {
                    json!({
                        "name": t["name"],
                        "description": t["description"].as_str().unwrap_or_default().chars().take(512).collect::<String>(),
                        "readOnly": t["annotations"]["readOnlyHint"]==true
                    })
                })
                .collect::<Vec<_>>();
            return Ok(json!({"tools":tools}));
        }
        Change::Add { revision, .. }
        | Change::Edit { revision, .. }
        | Change::Remove { revision, .. }
        | Change::Mode { revision, .. } => *revision,
    };
    if let Change::Add { entry, .. } | Change::Edit { entry, .. } = &change {
        entry.validate(profile, &root)?;
    }
    let err = "확장 설정 저장 실패 · 폴더 권한을 확인하세요.";
    fs::create_dir_all(&root).map_err(|_| err)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join("extensions-v1.lock"))
        .map_err(|_| err)?;
    lock.lock().map_err(|_| err)?;
    let mut store = match read(&root) {
        Ok(store) => store,
        // The screen showed an empty list with this problem.
        Err(_) if revision == 0 && matches!(change, Change::Add { .. }) => keep_damaged(&root)?,
        Err(message) => return Err(message),
    };
    if revision != store.revision {
        return Err("다른 창에서 설정이 변경되었습니다. 새로고침하세요.".into());
    }
    let missing = "등록된 항목을 찾지 못했습니다.";
    match change {
        Change::Add { entry, .. } => {
            if store.entries.contains_key(&entry.id) {
                return Err("이미 등록한 이름입니다.".into());
            }
            store.entries.insert(entry.id.clone(), entry);
        }
        Change::Edit { entry, .. } => {
            let old = store.entries.get_mut(&entry.id).ok_or(missing)?;
            if std::mem::discriminant(&old.source) != std::mem::discriminant(&entry.source) {
                return Err("종류를 변경할 수 없습니다.".into());
            }
            *old = entry;
        }
        Change::Remove { id, .. } => {
            store.entries.remove(&id).ok_or(missing)?;
        }
        Change::Mode { id, mode, .. } => store.entries.get_mut(&id).ok_or(missing)?.mode = mode,
        _ => unreachable!(),
    }
    if store.entries.len() > 128
        || store
            .entries
            .values()
            .filter(|e| matches!(e.source, Source::Mcp { .. }))
            .count()
            > 16
    {
        return Err("전체 128개, MCP 서버 최대 16개까지 등록할 수 있습니다.".into());
    }
    store.revision = store.revision.checked_add(1).ok_or(err)?;
    let bytes = serde_json::to_vec(&store).map_err(|_| err)?;
    if bytes.len() as u64 > MAX {
        return Err("확장 설정이 4 MiB를 초과합니다.".into());
    }
    model_state::replace_file(&root, &root.join(FILE), &bytes).map_err(|_| err)?;
    Ok(json!({"revision":store.revision}))
}

// Whether any user extension may be chosen without being named. A file that
// cannot be read contributes nothing here; loading it reports the problem.
pub fn has_auto(profile: &str) -> bool {
    model_state::profile_dir(profile).is_ok_and(|root| any_auto(&root))
}
fn any_auto(root: &Path) -> bool {
    read(root).is_ok_and(|store| store.entries.values().any(|e| e.mode == Mode::Auto))
        || file_servers(root).is_ok_and(|servers| servers.values().any(Result::is_ok))
        || super::skill_folders(root).into_iter().any(|(_, path)| {
            read_file(&path.join("SKILL.md"), 65536).is_ok_and(|raw| {
                super::parse_skill(&raw.replace("\r\n", "\n")).is_ok_and(|(h, _)| !h.manual)
            })
        })
}

#[test]
fn an_extension_from_any_source_keeps_the_requested_mode() {
    let root = std::env::temp_dir().join(format!("vibdle-auto-{}", getrandom::u64().unwrap()));
    std::fs::create_dir_all(root.join("skills/weekly")).unwrap();
    let write = |name: &str, text: &str| std::fs::write(root.join(name), text).unwrap();
    let skill = |manual: &str| {
        write(
            "skills/weekly/SKILL.md",
            &format!("---\nname: weekly\ndescription: d\n{manual}---\n본문"),
        )
    };
    skill("disable-model-invocation: true\n");
    assert!(!any_auto(&root));
    skill("");
    assert!(any_auto(&root));
    skill("disable-model-invocation: true\n");
    // Only a server that can be used counts, and a damaged file is no server.
    write("mcp.json", "{broken");
    write(FILE, "{broken");
    assert!(!any_auto(&root));
    let server = r#"{"mcpServers":{"own":{"command":"/bin/echo","allowedTools":["a"]}}}"#;
    write("mcp.json", server);
    assert!(any_auto(&root));
    std::fs::remove_dir_all(root).unwrap();
}
