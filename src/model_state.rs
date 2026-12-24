//! One local archive per connection profile. Only the server can supply reports.
//! The UI port and request credentials never participate in record identity.
use crate::{
    Result, language,
    routing::{self, Route, Router},
    tokens, work,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const FILE: &str = "model-state-v1.json";
const MAX_BYTES: u64 = 16 * 1024 * 1024;
fn read_error(path: &Path) -> String {
    format!(
        "모델 기록을 읽을 수 없습니다. 원본 파일은 그대로 있습니다: {} · 파일을 고치거나 다른 이름으로 옮긴 뒤 다시 시도하세요.",
        path.display()
    )
}
const WRITE_ERROR: &str = "모델 기록 저장 실패 · 설정 폴더 권한과 디스크 여유 공간을 확인하세요.";

pub fn profile_dir(profile: &str) -> Result<PathBuf> {
    if let Some(root) = crate::app_env::var_os("CONFIG_DIR") {
        return Ok(PathBuf::from(root).join(profile));
    }
    #[cfg(windows)]
    if let Some(base) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        return Ok(migrate_root(&base, "RizZ", "Vibdle")?.join(profile));
    }
    let home = env::home_dir().ok_or("VIBDLE_CONFIG_DIR 설정 필요")?;
    Ok(migrate_root(&home, ".rizz", ".vibdle")?.join(profile))
}

fn migrate_root(base: &Path, previous: &str, current: &str) -> Result<PathBuf> {
    let new = base.join(current);
    let old = base.join(previous);
    if !new.exists() && old.is_dir() {
        // Move the whole root so both profiles, tools and model settings stay together.
        // Another launcher may finish the migration before this process does.
        if fs::rename(&old, &new).is_err() && !new.is_dir() {
            return Err(
                "기존 설정 폴더를 Vibdle 경로로 옮길 수 없습니다. 폴더 권한을 확인하세요.".into(),
            );
        }
    }
    Ok(new)
}

#[cfg(test)]
#[test]
fn moves_both_profiles_and_keeps_an_existing_destination() {
    let base = env::temp_dir().join(format!("vibdle-migration-{}", getrandom::u64().unwrap()));
    let previous = base.join("previous");
    for name in ["local", "openrouter"] {
        let profile = previous.join(name);
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join(FILE), "{}").unwrap();
    }
    let current = migrate_root(&base, "previous", "current").unwrap();
    for name in ["local", "openrouter"] {
        assert_eq!(
            fs::read_to_string(current.join(name).join(FILE)).unwrap(),
            "{}"
        );
    }
    assert!(!previous.exists());
    fs::create_dir(&previous).unwrap();
    assert_eq!(migrate_root(&base, "previous", "current").unwrap(), current);
    assert!(previous.is_dir());
    fs::remove_dir_all(base).unwrap();
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Chat,
    Work,
    Deep,
    Agents,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Preferences {
    pub max_tokens: u32,
    pub stream: bool,
    pub auto: bool,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub mode: Mode,
    pub preferences: Preferences,
    pub language: language::Options,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    report: Option<Value>,
    pub settings: Option<Settings>,
}

type Archive = BTreeMap<String, BTreeMap<String, Record>>;

impl Record {
    pub fn unused(&self) -> bool {
        self.report.is_none() && self.settings.is_none()
    }
}

pub struct Store<'a> {
    root: PathBuf,
    endpoint: &'a str,
    model: &'a str,
}

fn read_archive(path: &Path) -> Result<Archive> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Archive::new()),
        Ok(m) if m.is_file() && m.len() <= MAX_BYTES => (),
        _ => return Err(read_error(path)),
    }
    let file = File::open(path).map_err(|_| read_error(path))?;
    serde_json::from_reader(std::io::BufReader::new(file.take(MAX_BYTES + 1)))
        .map_err(|_| read_error(path))
}

pub fn valid_model_id(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 512
        && !model.contains(|c: char| c.is_whitespace() || c.is_control())
}

pub(crate) fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

impl<'a> Store<'a> {
    pub fn new(profile: &str, provider: &'a Router, model: &'a str) -> Result<Self> {
        Ok(Self {
            root: profile_dir(profile)?,
            endpoint: provider.endpoint(),
            model,
        })
    }
    pub fn read(&self) -> Result<Record> {
        let mut archive = read_archive(&self.root.join(FILE))?;
        let record = archive
            .get_mut(self.endpoint)
            .and_then(|models| models.remove(self.model))
            .unwrap_or_default();
        if let Some(settings) = &record.settings {
            tokens::validate(settings.preferences.max_tokens)?;
        }
        Ok(record)
    }
    fn update(&self, edit: impl FnOnce(&mut Record)) -> Result<()> {
        fs::create_dir_all(&self.root).map_err(|_| WRITE_ERROR)?;
        // The lock stays at a stable path while the archive itself is atomically replaced.
        let lock = private_file()
            .create(true)
            .truncate(false)
            .open(self.root.join("model-state-v1.lock"))
            .map_err(|_| WRITE_ERROR)?;
        lock.lock().map_err(|_| WRITE_ERROR)?;
        let path = self.root.join(FILE);
        let mut archive = read_archive(&path)?;
        let models = archive.entry(self.endpoint.into()).or_default();
        let record = models.entry(self.model.into()).or_default();
        edit(record);
        if record.report.is_none() && record.settings.is_none() {
            models.remove(self.model);
        }
        let bytes = serde_json::to_vec(&archive).map_err(|_| WRITE_ERROR)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("모델 기록 저장 한도 초과".into());
        }
        replace_file(&self.root, &path, &bytes)
    }
    pub fn save_settings(&self, settings: Option<Settings>) -> Result<()> {
        if let Some(s) = &settings {
            tokens::validate(s.preferences.max_tokens)?;
        }
        self.update(|r| r.settings = settings)
    }
    pub fn clear_report(&self) -> Result<()> {
        self.update(|r| r.report = None)
    }

    pub fn complete_first_use(&self, mut report: Value, mut defaults: Settings) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Recommendation {
            mode: Mode,
            max_tokens: u32,
            skip_repair: bool,
        }
        let settings = if report["recommendation"].is_null() {
            None
        } else {
            let rec: Recommendation = serde_json::from_value(report["recommendation"].clone())
                .map_err(|_| "모델 추천 설정 형식 오류")?;
            defaults.mode = rec.mode;
            defaults.preferences.max_tokens = tokens::validate(rec.max_tokens)?;
            defaults.language.skip_repair = rec.skip_repair;
            Some(defaults)
        };
        report["diagnosedAt"] = json!(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs()
        );
        report["automatic"] = json!(true);
        self.update(|record| {
            // Another tab may have explicitly saved settings during the test.
            if record.unused() {
                record.settings = settings;
            }
            record.report.get_or_insert(report);
        })
    }
}

// A failed disk write must not discard an already billed diagnostic response.
pub fn remember(profile: &str, provider: &Router, report: &mut Value) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    report["diagnosedAt"] = json!(now);
    let model = report["model"].as_str().unwrap();
    let result = Store::new(profile, provider, model)
        .and_then(|s| s.update(|r| r.report = Some(report.clone())));
    if let Err(e) = result {
        report["storageError"] = json!(e);
    }
}

// A crash or power loss can leave a half-written copy next to the real file.
fn remove_stale_copies(root: &Path) {
    const STALE: std::time::Duration = std::time::Duration::from_secs(3600);
    let ours = |name: &str| {
        name.strip_prefix(".vibdle-")
            .and_then(|s| s.strip_suffix(".tmp"))
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        if ours(&entry.file_name().to_string_lossy())
            && entry.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.modified()
                        .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > STALE))
            })
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[test]
fn only_old_unfinished_copies_are_removed() {
    let root = std::env::temp_dir().join(format!("vibdle-stale-{}", getrandom::u64().unwrap()));
    fs::create_dir_all(&root).unwrap();
    let old = SystemTime::now() - std::time::Duration::from_secs(7200);
    for (name, aged) in [
        (".vibdle-1a.tmp", true),
        (".vibdle-2b.tmp", false),
        (".vibdle-note.tmp", true),
        ("notes.tmp", true),
    ] {
        let file = fs::File::create(root.join(name)).unwrap();
        if aged {
            file.set_modified(old).unwrap();
        }
    }
    replace_file(&root, &root.join("data.json"), b"{}").unwrap();
    let mut names: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            ".vibdle-2b.tmp",
            ".vibdle-note.tmp",
            "data.json",
            "notes.tmp"
        ]
    );
    fs::remove_dir_all(root).unwrap();
}

pub fn replace_file(root: &Path, path: &Path, bytes: &[u8]) -> Result<()> {
    remove_stale_copies(root);
    let id = getrandom::u64().map_err(|_| WRITE_ERROR)?;
    let tmp = root.join(format!(".vibdle-{id:x}.tmp"));
    let mut out = private_file()
        .create_new(true)
        .open(&tmp)
        .map_err(|_| WRITE_ERROR)?;
    let written = out.write_all(bytes).and_then(|_| out.sync_all());
    drop(out);
    if written.and_then(|_| fs::rename(&tmp, path)).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(WRITE_ERROR.into());
    }
    Ok(())
}

impl Mode {
    pub fn main(self) -> work::Mode {
        match self {
            Mode::Chat => work::Mode::Basic,
            Mode::Work => work::Mode::Auto,
            Mode::Deep => work::Mode::Deep,
            // Only an explicit task list enters the manual batch endpoint.
            Mode::Agents => work::Mode::Basic,
        }
    }
}

impl From<work::Mode> for Mode {
    fn from(value: work::Mode) -> Self {
        match value {
            work::Mode::Basic => Self::Chat,
            work::Mode::Auto => Self::Work,
            work::Mode::Deep => Self::Deep,
        }
    }
}

impl Settings {
    fn apply_cli_overrides(&mut self) -> Result<()> {
        if let Ok(value) = crate::app_env::var("MAX_TOKENS") {
            self.preferences.max_tokens = tokens::validate(
                value
                    .parse()
                    .map_err(|_| "VIBDLE_MAX_TOKENS에 정수를 입력하세요.")?,
            )?;
        }
        if let Ok(value) = crate::app_env::var("LANGUAGE") {
            self.language.fixed = match value.as_str() {
                "auto" => false,
                "ko-en" => true,
                _ => return Err("VIBDLE_LANGUAGE 값은 auto 또는 ko-en입니다.".into()),
            };
        }
        if let Ok(value) = crate::app_env::var("LANGUAGE_REPAIR") {
            self.language.skip_repair = value == "0";
        }
        Ok(())
    }
}

// Share only the original request defaults with workers, never the main model's
// resolved preferences. The reservation remains live until inference finishes.
#[derive(Clone, Copy)]
pub struct Dispatch<'a> {
    pub live_settings: bool,
    pub first_use: Option<&'a crate::optimization::FirstUse<'a>>,
    pub router: &'a Router,
    pub profile: &'a str,
    pub requested: &'a str,
    pub common: Settings,
    pub cli: bool,
}

pub struct Assignment<'a> {
    pub dispatch: Dispatch<'a>,
    pub route: Route<'a>,
    pub settings: Settings,
    unused: bool,
}

impl Assignment<'_> {
    // Reserving a route is not inference. A request can still fail local
    // validation, exceed its context, or be cancelled before a model responds.
    pub fn record_use(&self) {
        if self.unused
            && let Some(first_use) = self.dispatch.first_use
        {
            first_use.record(&self.route, self.dispatch.common);
        }
    }
}

impl<'a> Dispatch<'a> {
    pub fn automatic(self) -> bool {
        self.router.pooled() && self.requested == routing::AUTO
    }
    pub fn assign(self) -> Result<Assignment<'a>> {
        self.assign_for(false)
    }
    pub fn assign_for(self, image: bool) -> Result<Assignment<'a>> {
        let limits = self.router.model_limits(self.requested);
        let mut route = self.router.route_for(self.requested, limits, image)?;
        // Direct UI requests already carry the user's live, possibly edited settings.
        let record = Store::new(self.profile, self.router, &route.model).and_then(|s| s.read());
        let unused = record.as_ref().is_ok_and(Record::unused);
        let restored = self.automatic() || !self.live_settings;
        let saved = if restored || self.cli {
            // Damaged records only lose the per-model defaults. They must not
            // stop a question that works without them.
            match record {
                Ok(record) => record.settings,
                Err(reason) => {
                    static NOTICE: std::sync::Once = std::sync::Once::new();
                    NOTICE.call_once(|| {
                        eprintln!("모델별 설정 없이 공통 설정으로 진행합니다. {reason}");
                    });
                    None
                }
            }
        } else {
            None
        };
        let mut settings = saved.unwrap_or(self.common);
        if !restored
            || matches!(settings.mode, Mode::Agents)
            || matches!(self.common.mode, Mode::Agents)
        {
            settings.mode = self.common.mode;
        }
        if self.cli {
            settings.apply_cli_overrides()?;
        }
        if self.automatic()
            && let Some(info) = &mut route.info
        {
            info["harness"] = json!({
                "source":if saved.is_some() {"model"} else {"common"},
                "settings":settings
            });
        }
        Ok(Assignment {
            dispatch: self,
            route,
            settings,
            unused,
        })
    }
}
