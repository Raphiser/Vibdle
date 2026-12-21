//! A foreground turn only records destinations. The background worker never
//! receives a prompt, conversation, tool call or credential from that turn.
use crate::{
    Result,
    model_state::{self, Settings, Store},
    routing::{Route, Router},
    work,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, OpenOptions},
    sync::{Arc, Mutex, Weak},
    thread,
};

const FILE: &str = "auto-diagnosis.json";

pub fn enabled(profile: &str) -> bool {
    let Ok(dir) = model_state::profile_dir(profile) else {
        return false;
    };
    match fs::read(dir.join(FILE)) {
        Ok(data) => serde_json::from_slice(&data).unwrap_or(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            profile == "local" && crate::app_env::var("AUTO_DIAGNOSE").as_deref() != Ok("0")
        }
        _ => false,
    }
}

pub fn configure(profile: &str, enabled: bool) -> Result<()> {
    let dir = model_state::profile_dir(profile)?;
    fs::create_dir_all(&dir).map_err(|_| "자동 설정 폴더를 생성할 수 없습니다.")?;
    model_state::replace_file(&dir, &dir.join(FILE), enabled.to_string().as_bytes())
}

#[derive(Clone)]
struct Job {
    profile: String,
    router: Weak<Router>,
    server: String,
    model: String,
    defaults: Settings,
}

// Retain the current job at the head for deduplication and progress reporting.
static JOBS: Mutex<VecDeque<Job>> = Mutex::new(VecDeque::new());

pub fn status(profile: &str) -> Value {
    let pending: Vec<_> = JOBS
        .lock()
        .unwrap()
        .iter()
        .filter(|j| j.profile == profile && j.router.strong_count() != 0)
        .map(|j| j.model.clone())
        .collect();
    json!({"enabled":enabled(profile),"pending":pending})
}

pub struct FirstUse<'a> {
    current: &'a (dyn Fn() -> Result<()> + Sync),
    router: Weak<Router>,
    profile: String,
    models: Mutex<BTreeMap<String, (String, Settings)>>,
}

impl<'a> FirstUse<'a> {
    pub fn new(
        profile: &str,
        router: &Arc<Router>,
        current: &'a (dyn Fn() -> Result<()> + Sync),
    ) -> Option<Self> {
        enabled(profile).then(|| Self {
            current,
            profile: profile.to_owned(),
            router: Arc::downgrade(router),
            models: Mutex::default(),
        })
    }

    pub fn record(&self, route: &Route, defaults: Settings) {
        self.models
            .lock()
            .unwrap()
            .entry(route.model.clone())
            .or_insert_with(|| (route.server().to_owned(), defaults));
    }
}

impl Drop for FirstUse<'_> {
    fn drop(&mut self) {
        // A cancelled turn must not schedule more inference on its way out.
        if (self.current)().is_err() {
            return;
        }
        let mut jobs = JOBS.lock().unwrap();
        let idle = jobs.is_empty();
        for (model, (server, defaults)) in std::mem::take(self.models.get_mut().unwrap()) {
            if jobs.len() >= 128
                || jobs
                    .iter()
                    .any(|job| job.model == model && job.router.ptr_eq(&self.router))
            {
                continue;
            }
            jobs.push_back(Job {
                profile: self.profile.clone(),
                router: self.router.clone(),
                server,
                model,
                defaults,
            });
        }
        if idle
            && !jobs.is_empty()
            && thread::Builder::new()
                .name("vibdle-diagnosis".into())
                .spawn(drain)
                .is_err()
        {
            jobs.clear();
            eprintln!("자동 진단을 시작할 수 없습니다.");
        }
    }
}

fn drain() {
    loop {
        let job = JOBS.lock().unwrap().front().cloned();
        let Some(job) = job else { return };
        if let Err(error) = job.run() {
            eprintln!("자동 진단 보류 · {error}");
        }
        let mut jobs = JOBS.lock().unwrap();
        jobs.pop_front();
        if jobs.is_empty() {
            return;
        }
    }
}

impl Job {
    fn run(&self) -> Result<()> {
        let profile = &self.profile;
        if self.router.strong_count() == 0 || !enabled(profile) {
            return Ok(());
        }
        // Serialize across running copies without holding the model archive lock
        // during inference. A second process rechecks the record after waiting.
        let dir = model_state::profile_dir(profile)?;
        fs::create_dir_all(&dir).map_err(|_| "설정 폴더 확인 필요")?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("auto-diagnosis.lock"))
            .map_err(|_| "진단 잠금 파일 확인 필요")?;
        lock.lock().map_err(|_| "진단 잠금 실패")?;
        let Some(router) = self.router.upgrade() else {
            return Ok(());
        };
        let current = || Arc::strong_count(&router) > 1 && enabled(profile);
        let store = Store::new(profile, &router, &self.model)?;
        if !current() || !store.read()?.unused() {
            return Ok(());
        }
        let route = router.diagnostic_route(&self.server, &self.model)?;
        let mut report =
            work::diagnostics::background(route.provider(), profile, &self.model, &current)?;
        if current() {
            route.annotate(&mut report);
            store.complete_first_use(report, self.defaults)?;
        }
        Ok(())
    }
}
