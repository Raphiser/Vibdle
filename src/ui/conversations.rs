//! Conversations are profile-local. Only the conversation explicitly opened
//! by the user is eligible to supply context to the existing chat pipeline.
use super::{Error, Result, decode};
use crate::model_state;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

const LIMIT: usize = 32 * 1024 * 1024;
pub(super) const REQUEST_LIMIT: usize = 8 * 1024 * 1024;
const READ: &str = "대화를 읽지 못했어요. 원본은 그대로 두고 설정 폴더의 대화 파일을 복사한 뒤 백업에서 복원하세요.";
const RECOVERY: &str = "일부 대화를 읽을 수 없어 원본을 보존했어요. 정상 대화는 읽기 전용으로 열립니다. 대화 옵션에서 파일로 내보낸 뒤 백업을 복원하세요.";
const WRITE: &str = "대화를 저장하지 못했어요. 설정 폴더의 권한과 남은 공간을 확인하세요.";
const STALE: &str =
    "다른 창에서 이 대화를 변경하거나 삭제했어요. 필요한 내용을 복사한 후 새로고침하세요.";

#[derive(Clone, Copy)]
pub(super) enum Scope {
    Work,
    Personal,
}

impl Scope {
    fn file(self) -> &'static str {
        match self {
            Self::Work => "conversations-v1.json",
            Self::Personal => "personal-conversations-v1.json",
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Chat {
    id: String,
    title: String,
    entries: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ask: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferences: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    guided_draft: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    walked_through: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u64,
    chat: Chat,
    // Unix milliseconds of the last save. Absent in records from older versions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated: Option<u64>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Archive {
    active_id: Option<String>,
    chats: Vec<Record>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    recovery: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    List,
    Open {
        id: String,
    },
    Save {
        chat: Chat,
        version: u64,
        activate: bool,
    },
    Select {
        id: Option<String>,
    },
    Delete {
        id: String,
        version: u64,
    },
}

// The parser refuses 128 nested levels, and the archive adds a few of its own.
// A deeper record would make every saved conversation unreadable.
const MAX_DEPTH: usize = 64;

fn safe_fields(value: &Value) -> bool {
    safe_within(value, MAX_DEPTH)
}

fn safe_within(value: &Value, depth: usize) -> bool {
    let Some(depth) = depth.checked_sub(1) else {
        return false;
    };
    match value {
        Value::Array(items) => items.iter().all(|item| safe_within(item, depth)),
        Value::Object(fields) => fields.iter().all(|(key, item)| {
            !matches!(
                key.as_str(),
                "apiKey"
                    | "authorization"
                    | "documents"
                    | "attachments"
                    | "image"
                    | "mcp"
                    | "continuing"
                    | "__proto__"
            ) && safe_within(item, depth)
        }),
        _ => true,
    }
}

fn optional_array(value: &Value, valid: impl Fn(&Value) -> bool) -> bool {
    value.is_null()
        || value
            .as_array()
            .is_some_and(|items| items.iter().all(valid))
}

fn valid_results(entry: &Value) -> bool {
    let manual = entry["kind"] == "agents";
    let Some(tasks) = entry["tasks"].as_array() else {
        return !manual && entry["results"].is_null() && entry["states"].is_null();
    };
    let Some(states) = entry["states"].as_array() else {
        return false;
    };
    if tasks.len() != states.len() || !states.iter().all(Value::is_string) {
        return false;
    }
    let Some(results) = entry["results"].as_array() else {
        return entry["results"].is_null() && (!manual || entry["error"].is_string());
    };
    if results.len() > tasks.len() || (manual && results.len() != tasks.len()) {
        return false;
    }
    results.iter().enumerate().all(|(index, result)| {
        // Auto work can finish out of order. A cancelled stream serializes
        // unstarted slots as null. Manual batches always render every result.
        if !manual && result.is_null() {
            return states[index] != "done";
        }
        result.is_object()
            && (result["reply"].is_null() || result["reply"].is_string())
            && (result["error"].is_null() || result["error"].is_string())
            && (!manual || result["reply"].is_string() || result["error"].is_string())
            && optional_array(&result["calls"], Value::is_object)
    })
}

impl Chat {
    fn valid(&self, scope: Scope) -> bool {
        !self.id.is_empty()
            && self.id.len() <= 80
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && !self.title.trim().is_empty()
            && self.title.len() <= 512
            && self
                .ask
                .as_ref()
                .is_none_or(|a| a["base"].is_string() && a["files"].is_array() && safe_fields(a))
            && self
                .preferences
                .as_ref()
                .is_none_or(|p| p.is_object() && safe_fields(p))
            && self.entries.iter().all(|e| {
                e["prompt"].is_string()
                    && (e["reply"].is_null() || e["reply"].is_string())
                    && e["pending"] != true
                    && (e["artifact"].is_null() || e["artifact"]["text"].is_string())
                    && ["criteria", "fileNames", "tasks", "warnings"]
                        .iter()
                        .all(|field| optional_array(&e[field], Value::is_string))
                    && ["calls", "tools", "reviewHistory"]
                        .iter()
                        .all(|field| optional_array(&e[field], Value::is_object))
                    && optional_array(&e["reviews"], |v| v["review"]["status"].is_string())
                    && optional_array(&e["versions"], |v| v["text"].is_string())
                    && valid_results(e)
                    && match scope {
                        Scope::Work => matches!(
                            e["kind"].as_str(),
                            Some("chat" | "work" | "deep" | "agents" | "template")
                        ),
                        Scope::Personal => {
                            e["kind"] == "personal"
                                && e["reply"].is_string()
                                && e["records"]
                                    .as_array()
                                    .is_some_and(|ids| ids.iter().all(Value::is_string))
                        }
                    }
                    && safe_fields(e)
            })
    }
}

impl Archive {
    fn read(path: &std::path::Path, scope: Scope) -> Result<Self> {
        let error = || Error::message(500, READ);
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Ok(m) if m.is_file() && m.len() <= LIMIT as u64 => {}
            _ => return Err(error()),
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .map_err(|_| error())?
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| error())?;
        if bytes.len() > LIMIT {
            return Err(error());
        }
        let mut data: Self = match serde_json::from_slice(&bytes) {
            Ok(data) => data,
            Err(_) => {
                // Recover only a recognizable v1 envelope. An unknown file
                // format must never be interpreted as a writable, empty file.
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Envelope {
                    active_id: Option<String>,
                    chats: Vec<Value>,
                }
                let raw: Envelope = serde_json::from_slice(&bytes).map_err(|_| error())?;
                let mut seen = HashSet::new();
                let mut duplicates = HashSet::new();
                for id in raw.chats.iter().filter_map(|r| r["chat"]["id"].as_str()) {
                    if !seen.insert(id) {
                        duplicates.insert(id.to_owned());
                    }
                }
                Self {
                    active_id: raw.active_id,
                    chats: raw
                        .chats
                        .into_iter()
                        .filter_map(|r| serde_json::from_value::<Record>(r).ok())
                        .filter(|r| !duplicates.contains(&r.chat.id))
                        .collect(),
                    recovery: Some(RECOVERY),
                }
            }
        };
        let mut ids = HashSet::new();
        let mut duplicates = HashSet::new();
        for record in &data.chats {
            if !ids.insert(record.chat.id.clone()) {
                duplicates.insert(record.chat.id.clone());
            }
        }
        let count = data.chats.len();
        data.chats
            .retain(|r| r.version != 0 && !duplicates.contains(&r.chat.id) && r.chat.valid(scope));
        if data.chats.len() != count {
            data.recovery = Some(RECOVERY);
        }
        if data
            .active_id
            .as_ref()
            .is_some_and(|id| !data.chats.iter().any(|r| &r.chat.id == id))
        {
            data.active_id = None;
            data.recovery = Some(RECOVERY);
        }
        Ok(data)
    }

    fn edit(&mut self, change: Change, scope: Scope) -> Result<Value> {
        if self.recovery.is_some() {
            return Err(Error::message(409, RECOVERY));
        }
        let stale = || Error::message(409, STALE);
        match change {
            Change::List | Change::Open { .. } | Change::Select { .. } => {
                unreachable!("queries are handled before editing")
            }
            Change::Save {
                chat,
                version,
                activate,
            } => {
                if !chat.valid(scope) {
                    return Err(Error::message(400, "대화 형식을 확인하세요."));
                }
                match self.chats.iter().position(|r| r.chat.id == chat.id) {
                    Some(i) if self.chats[i].version == version => {
                        self.chats.remove(i);
                    }
                    None if version == 0 => {}
                    _ => return Err(stale()),
                }
                if activate {
                    self.active_id = Some(chat.id.clone());
                }
                let version = version.checked_add(1).ok_or_else(stale)?;
                let updated = SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .ok()
                    .map(|t| t.as_millis() as u64);
                self.chats.insert(
                    0,
                    Record {
                        version,
                        chat,
                        updated,
                    },
                );
                Ok(json!({"version":version,"updated":updated}))
            }
            Change::Delete { id, version } => {
                let i = self
                    .chats
                    .iter()
                    .position(|r| r.chat.id == id && r.version == version)
                    .ok_or_else(stale)?;
                self.chats.remove(i);
                if self.active_id.as_ref() == Some(&id) {
                    self.active_id = None;
                }
                Ok(json!({"deleted":true}))
            }
        }
    }
}

// Bind the selection to one atomic archive revision. A stale or damaged
// selection cannot hide a valid archive or select an unrelated conversation.
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone)]
struct Revision {
    modified: SystemTime,
    length: u64,
    #[cfg(unix)]
    inode: u64,
}

impl Revision {
    fn of(path: &Path) -> Option<Self> {
        let metadata = fs::symlink_metadata(path).ok()?;
        if !metadata.is_file() || metadata.len() > LIMIT as u64 {
            return None;
        }
        Some(Self {
            modified: metadata.modified().ok()?,
            length: metadata.len(),
            #[cfg(unix)]
            inode: std::os::unix::fs::MetadataExt::ino(&metadata),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Selection {
    revision: Revision,
    id: Option<String>,
}

fn selection(path: &Path, revision: &Revision, archive: &Archive) -> Option<Option<String>> {
    let path = path.with_extension("selection");
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 1024 {
        return None;
    }
    let saved: Selection = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if saved.revision != *revision
        || saved
            .id
            .as_ref()
            .is_some_and(|id| !archive.chats.iter().any(|r| &r.chat.id == id))
    {
        return None;
    }
    Some(saved.id)
}

// Keep at most the current work archive per engine. Navigation reads one
// record from this snapshot. Writes revalidate the disk copy under its lock.
struct Cached {
    path: PathBuf,
    revision: Revision,
    archive: Archive,
}
static WORK_ARCHIVE: Mutex<Option<Cached>> = Mutex::new(None);

fn view(path: &Path, scope: Scope, query: Option<Change>) -> Result<Value> {
    let mut cache = WORK_ARCHIVE.lock().unwrap_or_else(|e| e.into_inner());
    let revision = Revision::of(path);
    let fresh;
    let archive = if let Some(rev) = revision.as_ref().filter(|_| matches!(scope, Scope::Work)) {
        if cache
            .as_ref()
            .is_none_or(|c| c.path != path || &c.revision != rev)
        {
            *cache = Some(Cached {
                path: path.to_owned(),
                revision: rev.clone(),
                archive: Archive::read(path, scope)?,
            });
        }
        &cache.as_ref().unwrap().archive
    } else {
        fresh = Archive::read(path, scope)?;
        &fresh
    };
    let active = revision
        .as_ref()
        .and_then(|r| selection(path, r, archive))
        .unwrap_or_else(|| archive.active_id.clone());
    match query {
        Some(Change::List) => {
            let chats: Vec<_> = archive.chats.iter().map(|r| {
                if active.as_ref() == Some(&r.chat.id) {
                    json!(r)
                } else {
                    json!({"version":r.version,"updated":r.updated,"chat":{"id":r.chat.id,"title":r.chat.title,"deferred":true}})
                }
            }).collect();
            Ok(json!({"activeId":active,"chats":chats,"recovery":archive.recovery}))
        }
        Some(Change::Open { id }) => archive
            .chats
            .iter()
            .find(|r| r.chat.id == id)
            .map(|r| json!(r))
            .ok_or_else(|| Error::message(409, STALE)),
        Some(Change::Select { id }) => {
            if id
                .as_ref()
                .is_some_and(|id| !archive.chats.iter().any(|r| &r.chat.id == id))
            {
                return Err(Error::message(409, STALE));
            }
            if let Some(revision) = revision
                && archive.recovery.is_none()
                && active != id
            {
                let bytes = serde_json::to_vec(&Selection { revision, id })
                    .map_err(|_| Error::message(500, WRITE))?;
                model_state::replace_file(
                    path.parent().unwrap(),
                    &path.with_extension("selection"),
                    &bytes,
                )
                .map_err(|_| Error::message(500, WRITE))?;
            }
            Ok(json!({"selected":true}))
        }
        None => {
            let mut result = json!(archive);
            result["activeId"] = json!(active);
            Ok(result)
        }
        _ => unreachable!("only reads and selections use a cached archive"),
    }
}

fn access(profile: &str, scope: Scope, change: Option<Change>) -> Result<Value> {
    let write_error = || Error::message(500, WRITE);
    let dir = model_state::profile_dir(profile).map_err(|_| Error::message(500, READ))?;
    let path = dir.join(scope.file());
    if matches!(change, None | Some(Change::List | Change::Open { .. })) {
        return view(&path, scope, change);
    }
    let change = change.unwrap();
    // Serialize only edits, even across processes. Readers see a complete
    // snapshot. Per-chat versions allow concurrent edits to unrelated chats.
    fs::create_dir_all(&dir).map_err(|_| write_error())?;
    let lock = model_state::private_file()
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|_| write_error())?;
    lock.lock().map_err(|_| write_error())?;
    if matches!(change, Change::Select { .. }) {
        return view(&path, scope, Some(change));
    }
    let mut archive = Archive::read(&path, scope)?;
    if let Some(selected) = Revision::of(&path).and_then(|r| selection(&path, &r, &archive)) {
        archive.active_id = selected;
    }
    let result = archive.edit(change, scope)?;
    let bytes = serde_json::to_vec(&archive).map_err(|_| write_error())?;
    if bytes.len() > LIMIT {
        return Err(Error::message(
            413,
            "대화 저장 공간이 가득 찼어요. 필요한 내용을 따로 보관한 뒤 이전 대화를 삭제하세요.",
        ));
    }
    model_state::replace_file(&dir, &path, &bytes).map_err(|_| write_error())?;
    if matches!(scope, Scope::Work)
        && let Some(revision) = Revision::of(&path)
    {
        *WORK_ARCHIVE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Cached {
            path,
            revision,
            archive,
        });
    }
    Ok(result)
}

pub(super) fn handle(profile: &str, scope: Scope, body: Option<&[u8]>) -> Result<Value> {
    access(profile, scope, body.map(decode).transpose()?)
}

// Only interactive chat participates. Never include saved turns in an
// inference request until the user explicitly selects the conversation.
#[derive(Default)]
pub(crate) struct Terminal {
    active: Option<Record>,
    listed: Vec<(String, u64)>,
}

#[derive(Default)]
pub(crate) struct TerminalHistory {
    pub complete: Vec<Value>,
    // Only /continue may opt into sending the last unfinished exchange.
    pub pending: Option<Pending>,
}

pub(crate) struct Pending {
    pub prompt: String,
    pub reply: String,
    pub model: String,
    pub restored: bool,
}

impl TerminalHistory {
    pub fn push(&mut self, prompt: String, reply: String, model: String, truncated: bool) {
        if truncated {
            self.pending = Some(Pending {
                prompt,
                reply,
                model,
                restored: false,
            });
            return;
        }
        self.pending = None;
        self.complete.push(json!({"role":"user","content":prompt}));
        self.complete
            .push(json!({"role":"assistant","content":reply}));
        if self.complete.len() > 16 {
            self.complete.drain(..2);
        }
    }

    fn restore(entries: &[Value]) -> Self {
        let mut history = Self::default();
        for (index, entry) in entries.iter().enumerate().rev() {
            let Some(reply) = entry["reply"].as_str().filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            if entry["kind"] == "agents"
                || entry["pending"] == true
                || entry["cancelled"] == true
                || !entry["error"].is_null()
                || !entry["partialError"].is_null()
            {
                continue;
            }
            let status = entry["responseStatus"].as_str();
            if entry["truncated"] == true || status == Some("truncated") {
                if index + 1 == entries.len() && matches!(status, None | Some("truncated")) {
                    let model = entry["route"]["model"]
                        .as_str()
                        .or_else(|| entry["model"].as_str());
                    history.pending = Some(Pending {
                        prompt: entry["prompt"].as_str().unwrap_or_default().into(),
                        reply: reply.into(),
                        model: model.unwrap_or_default().into(),
                        restored: true,
                    });
                }
                continue;
            }
            if !entry["responseStatus"].is_null() && status != Some("complete") {
                continue;
            }
            let text = entry["artifact"]["text"].as_str().unwrap_or(reply);
            history
                .complete
                .push(json!({"role":"assistant","content":text}));
            history
                .complete
                .push(json!({"role":"user","content":entry["prompt"]}));
            if history.complete.len() == 16 {
                break;
            }
        }
        history.complete.reverse();
        history
    }
}

impl Terminal {
    fn read(profile: &str) -> crate::Result<Archive> {
        let path = model_state::profile_dir(profile)?.join(Scope::Work.file());
        Archive::read(&path, Scope::Work).map_err(|err| err.1.into_owned())
    }

    pub(crate) fn list(&mut self, profile: &str) -> crate::Result<()> {
        self.listed.clear();
        let archive = Self::read(profile)?;
        if let Some(notice) = archive.recovery {
            eprintln!("{notice}");
        }
        for record in archive.chats {
            self.listed.push((record.chat.id, record.version));
            eprintln!(
                "{}  {}",
                self.listed.len(),
                record.chat.title.replace(char::is_control, " ")
            );
        }
        if self.listed.is_empty() {
            eprintln!("저장된 대화가 없습니다.");
        }
        Ok(())
    }

    pub(crate) fn resume(&mut self, profile: &str, number: &str) -> crate::Result<TerminalHistory> {
        // Bind numbers to the list the user saw, even if another window
        // has since reordered the archive or modified a conversation.
        let (id, version) = number
            .trim()
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|i| self.listed.get(i))
            .ok_or("/history 목록을 확인하고 /resume 번호를 입력하세요.")?;
        let archive = Self::read(profile)?;
        if let Some(notice) = archive.recovery {
            return Err(notice.into());
        }
        let record = archive
            .chats
            .into_iter()
            .find(|r| r.chat.id == *id && r.version == *version)
            .ok_or("대화가 변경됐습니다. /history 목록을 다시 확인하세요.")?;
        let history = TerminalHistory::restore(&record.chat.entries);
        if (history.complete.is_empty() && history.pending.is_none()) || record.chat.ask.is_some() {
            return Err("완료되지 않은 대화나 병렬 작업은 웹 화면에서 확인하세요.".into());
        }
        eprintln!(
            "{} · 다음 질문에 이전 대화 {}쌍을 포함합니다.",
            record.chat.title.replace(char::is_control, " "),
            history.complete.len() / 2
        );
        if history.pending.is_some() {
            eprintln!("출력 한도에서 멈춘 마지막 답변은 /continue 로 이어갈 수 있습니다.");
        }
        self.active = Some(record);
        Ok(history)
    }

    pub(crate) fn append(
        &mut self,
        profile: &str,
        model: &str,
        prompt: &str,
        reply: &str,
        truncated: bool,
        continuing: bool,
    ) -> crate::Result<()> {
        if self.active.is_none() {
            let id = getrandom::u64().map_err(|_| WRITE)?;
            self.active = Some(Record {
                updated: None,
                version: 0,
                chat: Chat {
                    id: format!("cli-{id:x}"),
                    title: prompt.chars().take(46).collect(),
                    entries: Vec::new(),
                    ask: None,
                    preferences: None,
                    guided_draft: None,
                    walked_through: None,
                },
            });
        }
        let record = self.active.as_mut().unwrap();
        let status = if truncated { "truncated" } else { "complete" };
        // A continuation extends the same CLI exchange. Leave a resumed
        // browser entry and its attached document history untouched.
        if continuing
            && let Some(last) = record.chat.entries.last_mut()
            && last["source"] == "cli"
            && last["prompt"] == prompt
            && last["truncated"] == true
            && last["artifact"].is_null()
        {
            if last["model"] != model {
                return Err("원래 모델과 다른 모델의 답변은 합쳐 저장할 수 없습니다.".into());
            }
            last["reply"] = json!(reply);
            last["truncated"] = json!(truncated);
            last["responseStatus"] = json!(status);
        } else {
            record.chat.entries.push(json!({
                "kind":"chat","source":"cli","prompt":prompt,"model":model,"reply":reply,
                "truncated":truncated,"responseStatus":status
            }));
        }
        if serde_json::to_vec(&record.chat).map_err(|_| WRITE)?.len() + 128 > REQUEST_LIMIT {
            return Err(
                "대화 저장 한도인 8MB를 넘었습니다. /clear 로 새 대화를 시작하세요.".into(),
            );
        }
        let result = access(
            profile,
            Scope::Work,
            Some(Change::Save {
                chat: record.chat.clone(),
                version: record.version,
                activate: true,
            }),
        )
        .map_err(|err| err.1.into_owned())?;
        record.version = result["version"].as_u64().ok_or(WRITE)?;
        Ok(())
    }
}

#[test]
fn terminal_resume_excludes_unfinished_exchanges_and_retains_explicit_continuation() {
    let mut entries = vec![
        json!({"kind":"chat","prompt":"first","reply":"legacy answer"}),
        json!({"kind":"work","prompt":"second","reply":"draft","responseStatus":"complete","artifact":{"text":"final"}}),
    ];
    for flag in [
        json!({"error":"failed"}),
        json!({"partialError":"disconnected"}),
        json!({"truncated":true}),
        json!({"responseStatus":"partial"}),
        json!({"responseStatus":"cancelled"}),
        json!({"responseStatus":"failed"}),
        json!({"responseStatus":"truncated"}),
    ] {
        let mut entry = json!({"kind":"chat","prompt":"third","reply":"incomplete",
            "model":"@vibdle-auto","route":{"model":"assigned"}});
        entry
            .as_object_mut()
            .unwrap()
            .extend(flag.as_object().unwrap().clone());
        entries.push(entry);
    }
    let history = TerminalHistory::restore(&entries);
    assert_eq!(history.complete.len(), 4);
    assert_eq!(history.complete[1]["content"], "legacy answer");
    assert_eq!(history.complete[3]["content"], "final");
    let pending = history.pending.unwrap();
    assert_eq!(pending.prompt, "third");
    assert_eq!(pending.reply, "incomplete");
    assert_eq!(pending.model, "assigned");
    assert!(pending.restored);
}

#[test]
fn malformed_batch_is_isolated_even_when_selected_and_source_is_preserved() {
    let root = std::env::temp_dir().join(format!("vibdle-results-{}", getrandom::u64().unwrap()));
    fs::create_dir(&root).unwrap();
    let path = root.join(Scope::Work.file());
    let normal = json!({"version":1,"chat":{"id":"good","title":"정상","entries":[
        {"kind":"agents","prompt":"작업","tasks":["작업"],"states":["done"],"results":[{"reply":"정상 결과"}]},
        {"kind":"work","prompt":"병렬","tasks":["A","B"],"states":["unknown","done"],
          "results":[null,{"reply":"완료"}],"error":"중단"}
    ]}});
    for selected in ["good", "bad"] {
        for result in [
            Value::Null,
            json!({"reply":42}),
            json!({"reply":"OK","calls":[null]}),
            json!({}),
        ] {
            let corrupt = json!({"version":1,"chat":{"id":"bad","title":"손상","entries":[
                {"kind":"agents","prompt":"작업","tasks":["작업"],"states":["done"],"results":[result]}
            ]}});
            let bytes = json!({"activeId":selected,"chats":[normal,corrupt]}).to_string();
            fs::write(&path, &bytes).unwrap();
            let mut archive = Archive::read(&path, Scope::Work).map_err(|e| e.1).unwrap();
            assert!(archive.recovery.is_some());
            assert_eq!(
                archive.active_id.as_deref(),
                (selected == "good").then_some("good")
            );
            assert_eq!(archive.chats.len(), 1);
            assert_eq!(archive.chats[0].chat.id, "good");
            assert_eq!(
                archive
                    .edit(
                        Change::Delete {
                            id: "good".into(),
                            version: 1
                        },
                        Scope::Work
                    )
                    .unwrap_err()
                    .0,
                409
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn records_that_could_not_be_read_back_are_refused() {
    let nest = |levels: usize| (0..levels).fold(json!(1), |inner, _| json!([inner]));
    let root = std::env::temp_dir().join(format!("vibdle-depth-{}", getrandom::u64().unwrap()));
    fs::create_dir(&root).unwrap();
    let path = root.join(Scope::Work.file());
    let mut archive = Archive::default();
    let mut save = |id: &str, extra: Value| {
        let chat = json!({"id":id,"title":id,"entries":[
            {"kind":"chat","prompt":"q","reply":"a","extra":extra}]});
        let change = json!({"op":"save","version":0,"activate":true,"chat":chat});
        let saved = archive.edit(serde_json::from_value(change).unwrap(), Scope::Work);
        fs::write(&path, serde_json::to_vec(&archive).unwrap()).unwrap();
        // Whatever was accepted must be readable again, with nothing left out.
        let read = Archive::read(&path, Scope::Work).map_err(|e| e.1).unwrap();
        assert!(read.recovery.is_none(), "{id}");
        assert_eq!(read.chats.len(), archive.chats.len());
        saved.map_err(|error| error.0)
    };
    assert!(save("normal", nest(60)).is_ok());
    for levels in [70, 118, 121, 126, 200] {
        assert_eq!(save(&format!("deep{levels}"), nest(levels)), Err(400));
    }
    fs::remove_dir_all(root).unwrap();
    assert!(!safe_fields(&json!({"a":[{"apiKey":"x"}]})));
}

#[test]
fn oversized_archives_and_old_exchanges_are_left_out() {
    let path = std::env::temp_dir().join(format!("vibdle-size-{}", getrandom::u64().unwrap()));
    let mut data = br#"{"activeId":null,"chats":[]}"#.to_vec();
    data.resize(LIMIT, b' ');
    fs::write(&path, &data).unwrap();
    assert!(Archive::read(&path, Scope::Work).is_ok());
    data.push(b' ');
    fs::write(&path, &data).unwrap();
    assert!(Archive::read(&path, Scope::Work).is_err());
    fs::remove_file(path).unwrap();
    let mut history = TerminalHistory::default();
    for i in 0..10 {
        history.push(format!("q{i}"), format!("a{i}"), "m".into(), false);
    }
    assert_eq!(history.complete.len(), 16);
    assert_eq!(history.complete[0]["content"], "q2");
    assert_eq!(history.complete[15]["content"], "a9");
}
