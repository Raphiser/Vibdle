use super::{
    FileConfig, Registry,
    network::{self, Endpoint},
    read_file, valid,
};
use crate::{
    Result,
    mcp::{Client, Config},
    model_state,
    transport::Check,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path};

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
                    check,
                )
            }
            Self::Http { endpoint } => Client::remote(endpoint.connect(profile)?, check),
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
        let file = root.join("mcp.json");
        if file.exists()
            && serde_json::from_str::<FileConfig>(&read_file(&file, 262144)?)
                .map_err(|_| "mcp.json 형식 오류")?
                .mcp_servers
                .contains_key(id)
        {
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
                        endpoint.connect(profile)?;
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
                endpoint.connect(profile)?;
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
    serde_json::from_str(&read_file(&file, MAX)?)
        .map_err(|_| "extensions-v1.json 형식을 확인하세요.".into())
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
        let store = read(&root)?;
        let mut view = json!(store);
        for (id, entry) in store.entries {
            if let Source::Skill { source } = entry.source {
                let mut detail = super::parse_import(&source)?;
                detail.as_object_mut().unwrap().remove("source");
                view["entries"][&id]["skill"] = detail;
            }
        }
        return Ok(view);
    };
    let revision = match &change {
        Change::Parse { source } => return super::parse_import(source),
        Change::Import { endpoint } => {
            let conn = endpoint.connect(profile)?;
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
            let conn = endpoint.connect(profile)?;
            let res = conn
                .probe(conn.request(reqwest::Method::HEAD), check)
                .map_err(|_| "연결 실패")?;
            return Ok(json!({"status":res.status().as_u16()}));
        }
        Change::Discover { server } => {
            let tools = server.connect(profile, &BTreeMap::new(), check)?.list(check)?.into_iter()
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
    let mut store = read(&root)?;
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

pub fn has_auto(profile: &str) -> Result<bool> {
    Ok(read(&model_state::profile_dir(profile)?)?
        .entries
        .values()
        .any(|e| e.mode == Mode::Auto))
}
