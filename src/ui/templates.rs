//! The profile's library of explicitly saved work templates.
use super::{Error, Result, decode};
use crate::model_state;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, sync::Mutex};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Template {
    name: String,
    prompt: String,
}
#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Library {
    revision: u64,
    items: Vec<Template>,
}

pub fn handle(profile: &str, edit: Option<&[u8]>) -> Result<Value> {
    let folder = model_state::profile_dir(profile).map_err(|e| Error(500, e.into()))?;
    let path = folder.join("templates-v1.json");
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    let read_err = || {
        Error::message(
            500,
            "저장한 업무 양식을 읽지 못했어요. 설정 폴더를 확인해 주세요.",
        )
    };
    let write_err = || {
        Error::message(
            500,
            "업무 양식을 저장하지 못했어요. 설정 폴더를 확인해 주세요.",
        )
    };
    let _file_lock = if edit.is_some() {
        fs::create_dir_all(&folder).map_err(|_| write_err())?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(folder.join("templates-v1.lock"))
            .map_err(|_| write_err())?;
        lock.try_lock().map_err(|_| {
            Error::message(409, "다른 창에서 저장 중이에요. 잠시 후 다시 시도하세요.")
        })?;
        Some(lock)
    } else {
        None
    };
    let mut library: Library = match fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() && m.len() <= 524288 => {
            serde_json::from_slice(&fs::read(&path).map_err(|_| read_err())?)
                .map_err(|_| read_err())?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Library::default(),
        _ => return Err(read_err()),
    };
    if let Some(edit) = edit {
        let incoming: Library = decode(edit)?;
        if incoming.revision != library.revision {
            return Err(Error::message(
                409,
                "다른 창에서 양식을 변경했어요. 다시 열어 주세요.",
            ));
        }
        if incoming.items.len() > 40
            || incoming.items.iter().any(|t| {
                t.name.trim().is_empty()
                    || t.name.chars().count() > 60
                    || t.prompt.trim().is_empty()
                    || t.prompt.len() > 8192
            })
        {
            return Err(Error::message(
                400,
                "양식은 40개까지, 이름은 60자까지, 내용은 8KB까지 저장할 수 있어요.",
            ));
        }
        library.items = incoming.items;
        library.revision = library.revision.wrapping_add(1);
        let bytes = serde_json::to_vec(&library).map_err(|_| write_err())?;
        if bytes.len() > 524288 {
            return Err(Error::message(400, "저장할 양식의 크기를 줄여 주세요."));
        }
        model_state::replace_file(&folder, &path, &bytes).map_err(|_| write_err())?;
    }
    Ok(json!(library))
}
