//! Profile-local personal records. Only the dedicated UI uses this endpoint.
//! Chat history, provider requests, tools and model settings never read this store.
use super::{Error, Result, decode, valid_prompt};
use crate::model_state;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, sync::Mutex};

const LIMIT: u64 = 16 * 1024 * 1024;
const READ: &str = "개인 기록을 읽지 못했어요. 설정 폴더와 personal-v1.json을 확인해 주세요.";
const WRITE: &str = "개인 기록을 저장하지 못했어요. 설정 폴더의 권한과 남은 공간을 확인해 주세요.";
const STALE: &str = "이미 변경하거나 삭제한 기록이에요. 기록함에서 다시 확인해 주세요.";

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Schedule,
    Diary,
    Memo,
}

// Calendar dates are local wall dates, including for all-day events.
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Record {
    kind: Kind,
    date: String,
    time: String,
    text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    version: u32,
    record: Record,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Change {
    Add {
        record: Record,
    },
    Edit {
        id: String,
        version: u32,
        record: Record,
    },
    Delete {
        id: String,
        version: u32,
    },
}

fn valid_date(date: &str) -> bool {
    let b = date.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b[..4]
            .iter()
            .chain(&b[5..7])
            .chain(&b[8..])
            .all(u8::is_ascii_digit)
    {
        return false;
    }
    let y = date[..4].parse::<u32>().unwrap();
    let m = date[5..7].parse::<u32>().unwrap();
    let d = date[8..].parse::<u32>().unwrap();
    let max = match m {
        2 if y.is_multiple_of(400) || (y.is_multiple_of(4) && !y.is_multiple_of(100)) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    y > 0 && (1..=max).contains(&d)
}

impl Record {
    fn valid(&self) -> bool {
        let t = self.time.as_bytes();
        let time_ok = t.is_empty()
            || (self.kind == Kind::Schedule
                && matches!(
                    t,
                    [b'0'..=b'1', b'0'..=b'9', b':', b'0'..=b'5', b'0'..=b'9']
                        | [b'2', b'0'..=b'3', b':', b'0'..=b'5', b'0'..=b'9']
                ));
        valid_prompt(&self.text) && valid_date(&self.date) && time_ok
    }

    fn checked(mut self) -> Result<Self> {
        self.text = self.text.trim().to_owned();
        if !self.valid() {
            return Err(Error::message(
                400,
                "날짜와 시간, 기록 내용(최대 64KB)을 확인해 주세요.",
            ));
        }
        Ok(self)
    }
}

fn find(items: &[Item], id: &str, version: u32) -> Result<usize> {
    items
        .iter()
        .position(|i| i.id == id && i.version == version)
        .ok_or_else(|| Error::message(409, STALE))
}

pub fn handle(profile: &str, body: Option<&[u8]>) -> Result<Value> {
    let change = body.map(decode::<Change>).transpose()?;
    let folder = model_state::profile_dir(profile).map_err(|_| Error::message(500, READ))?;
    let path = folder.join("personal-v1.json");
    let read_error = || Error::message(500, READ);
    let write_error = || Error::message(500, WRITE);
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| read_error())?;
    // Lock the stable sidecar, not the data file which is replaced on commit.
    let _lock = if change.is_some() {
        fs::create_dir_all(&folder).map_err(|_| write_error())?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(folder.join("personal-v1.lock"))
            .map_err(|_| write_error())?;
        lock.try_lock().map_err(|_| {
            Error::message(409, "다른 창에서 저장 중이에요. 잠시 후 다시 시도하세요.")
        })?;
        Some(lock)
    } else {
        None
    };
    let mut items: Vec<Item> = match fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() && m.len() <= LIMIT => {
            serde_json::from_slice(&fs::read(&path).map_err(|_| read_error())?)
                .map_err(|_| read_error())?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        _ => return Err(read_error()),
    };
    let mut ids = HashSet::new();
    if items
        .iter()
        .any(|i| !i.record.valid() || i.version == 0 || i.id.is_empty() || !ids.insert(&i.id))
    {
        return Err(read_error());
    }
    let result = match change {
        None => return Ok(json!({"items":items})),
        Some(Change::Add { record }) => {
            let record = record.checked()?;
            if let Some(item) = items.iter().find(|i| i.record == record) {
                return Ok(json!({"item":item, "duplicate":true}));
            }
            let id = format!("{:016x}", getrandom::u64().map_err(|_| write_error())?);
            if ids.contains(&id) {
                return Err(write_error());
            }
            items.push(Item {
                id,
                version: 1,
                record,
            });
            json!({"item":items.last()})
        }
        Some(Change::Edit {
            id,
            version,
            record,
        }) => {
            let index = find(&items, &id, version)?;
            let item = &mut items[index];
            item.version = version.checked_add(1).ok_or_else(write_error)?;
            item.record = record.checked()?;
            json!({"item":item})
        }
        Some(Change::Delete { id, version }) => {
            let index = find(&items, &id, version)?;
            items.remove(index);
            json!({"deleted":id})
        }
    };
    let bytes = serde_json::to_vec(&items).map_err(|_| write_error())?;
    if bytes.len() as u64 > LIMIT {
        return Err(Error::message(
            400,
            "개인 기록 저장 공간(16MB)이 가득 찼어요. 기록함을 정리해 주세요.",
        ));
    }
    model_state::replace_file(&folder, &path, &bytes).map_err(|_| write_error())?;
    Ok(result)
}
