#[cfg(feature = "cloud")]
mod cloud;
pub(crate) mod conversations;
mod http;
mod personal;
mod requests;
mod templates;
#[cfg(feature = "cloud")]
use crate::provider::Cloud;

use self::http::{Error, Method, Request, Response, Result};
use crate::{
    agents::{self, MAX_PROMPT_BYTES},
    extensions::Registry,
    harness, model_state, optimization,
    routing::{Router, ServerSpec},
    tokens, work,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    fmt::Write as _,
    io::{self, Write as _},
    net::{Ipv4Addr, TcpListener},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const HTML: &str = include_str!("../ui/index.html");
const CSS: &[u8] = include_bytes!("../ui/style.css");
const ICONS: &[u8] = include_bytes!("../ui/icons.js");
const APP: &[u8] = include_bytes!("../ui/app.js");
const LICENSE: &[u8] = include_bytes!("../ui/lucide-LICENSE.txt");
const APP_ICON: &[u8] = include_bytes!("../ui/app-icon.png");
const FOLD: &[u8] = include_bytes!("../ui/fold.png");
const MAX_REPLY_BYTES: usize = 1024 * 1024;
const KEY_CHANGED: &str = "서버 연결 정보가 변경되었습니다.";

// Capture and compare both fields under one lock. A model ID can be shared
// by unrelated server lists, including a new list from another browser tab.
#[derive(Clone)]
struct LocalConnection {
    router: Arc<Router>,
    revision: u64,
}

impl LocalConnection {
    fn check(&self, expected: Option<u64>) -> Result<()> {
        // A legacy tab that never supplied a revision can only be trusted
        // to know the connection the engine started with.
        if expected.unwrap_or(0) != self.revision {
            return Err(Error::message(409, KEY_CHANGED));
        }
        Ok(())
    }
}

enum Profile {
    Local(Mutex<LocalConnection>),
    #[cfg(feature = "cloud")]
    Cloud(Mutex<cloud::Session>),
}

impl Profile {
    fn open(name: &str) -> crate::Result<Self> {
        match name {
            "local" => Ok(Self::Local(Mutex::new(LocalConnection {
                router: Arc::new(Router::local()?),
                revision: 0,
            }))),
            #[cfg(feature = "cloud")]
            name => {
                let explicit = match name {
                    "api" => None,
                    _ => Some(Cloud::parse(name).ok_or("지원하지 않는 연결입니다.")?),
                };
                Ok(Self::Cloud(Mutex::new(cloud::Session::open(explicit)?)))
            }
            #[cfg(not(feature = "cloud"))]
            _ => Err("지원하지 않는 연결입니다.".into()),
        }
    }

    fn status(&self) -> Value {
        match self {
            Self::Local(local) => {
                let connection = local.lock().unwrap();
                json!({
                    "profile": "local", "maxAgents": agents::MAX_RUNNING,
                    "keyConfigured": connection.router.key_configured(),
                    "keyRevision": connection.revision
                })
            }
            #[cfg(feature = "cloud")]
            Self::Cloud(state) => state.lock().unwrap().status(),
        }
    }

    fn listing_provider(&self) -> Result<(Arc<Router>, u64)> {
        Ok(match self {
            Self::Local(local) => {
                let state = local.lock().unwrap();
                (state.router.clone(), state.revision)
            }
            #[cfg(feature = "cloud")]
            Self::Cloud(state) => {
                let state = state.lock().unwrap();
                (state.connection()?.1, state.revision)
            }
        })
    }

    fn request_provider(&self, key_revision: Option<u64>) -> Result<Arc<Router>> {
        match (self, key_revision) {
            (Self::Local(local), revision) => {
                let connection = local.lock().unwrap();
                connection.check(revision)?;
                Ok(connection.router.clone())
            }
            #[cfg(feature = "cloud")]
            (Self::Cloud(state), revision) => state.lock().unwrap().authorized(revision),
        }
    }

    fn provider_is_current(&self, expected: &Arc<Router>) -> bool {
        self.listing_provider()
            .is_ok_and(|(current, _)| Arc::ptr_eq(&current, expected))
    }

    fn servers(&self, body: Option<&[u8]>) -> Result<Value> {
        let local = match self {
            Self::Local(local) => local,
            #[cfg(feature = "cloud")]
            Self::Cloud(_) => return Err(Error::message(404, "폐쇄망 전용 메뉴입니다.")),
        };
        let mut snapshot = local.lock().unwrap().clone();
        if let Some(body) = body {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Edit {
                servers: Vec<ServerSpec>,
                key_revision: Option<u64>,
                #[serde(default)]
                test: bool,
            }
            let edit: Edit = decode(body)?;
            snapshot.check(edit.key_revision)?;
            snapshot.router = Arc::new(
                Router::configure(edit.servers, Some(&snapshot.router))
                    .map_err(|e| Error(400, e.into()))?,
            );
            if !edit.test {
                let mut current = local.lock().unwrap();
                current.check(Some(snapshot.revision))?;
                snapshot
                    .router
                    .persist()
                    .map_err(|e| Error(500, e.into()))?;
                snapshot.revision += 1;
                *current = snapshot.clone();
            }
        }
        let mut status = snapshot.router.status();
        local.lock().unwrap().check(Some(snapshot.revision))?;
        status["keyRevision"] = json!(snapshot.revision);
        Ok(status)
    }

    fn update_key(&self, body: &[u8]) -> Result<Value> {
        match (self, body) {
            (Self::Local(_), _) => Err(Error::message(404, "이 연결에는 키 설정 기능이 없습니다.")),
            #[cfg(feature = "cloud")]
            (Self::Cloud(state), body) => cloud::apply(state, body),
        }
    }
}

struct Slots {
    active: Arc<AtomicUsize>,
    limit: usize,
}

struct Slot(Arc<AtomicUsize>);

impl Slots {
    fn new(limit: usize) -> Self {
        Self {
            active: Arc::new(AtomicUsize::new(0)),
            limit,
        }
    }

    fn take(&self) -> Option<Slot> {
        let count = self.active.fetch_add(1, Ordering::Relaxed);
        (count < self.limit).then_some(Slot(Arc::clone(&self.active)))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Default)]
struct AgentBatch {
    active: bool,
    states: Vec<&'static str>,
    routes: Vec<Value>,
    // Finished answers, so that a stopped batch keeps what it already has.
    results: Vec<Value>,
    batch_id: Option<u32>,
}

impl AgentBatch {
    fn snapshot(&self) -> Value {
        let mut data = json!({"states":self.states});
        if !self.routes.is_empty() {
            data["routes"] = json!(self.routes);
            data["batchId"] = json!(self.batch_id);
        }
        data
    }
    // Send each finished answer once. The browser lists those it already holds.
    fn snapshot_after(&self, known: &[usize]) -> Value {
        let mut data = self.snapshot();
        let fresh: serde_json::Map<_, _> = self
            .results
            .iter()
            .enumerate()
            .filter(|(i, result)| !result.is_null() && !known.contains(i))
            .map(|(i, result)| (i.to_string(), result.clone()))
            .collect();
        if !fresh.is_empty() {
            data["results"] = fresh.into();
        }
        data
    }
}

struct BatchGuard<'a>(&'a Mutex<AgentBatch>);

impl<'a> BatchGuard<'a> {
    fn start(batch: &'a Mutex<AgentBatch>, count: usize) -> Result<Self> {
        let mut state = batch.lock().unwrap();
        if state.active {
            return Err(Error::message(409, "이미 에이전트 작업을 실행 중입니다."));
        }
        state.states = vec!["queued"; count];
        state.routes = vec![Value::Null; count];
        state.results = vec![Value::Null; count];
        state.batch_id = None;
        state.active = true;
        Ok(Self(batch))
    }

    fn set(&self, index: usize, state: &'static str) {
        self.0.lock().unwrap().states[index] = state;
    }
    fn finished(&self, index: usize, state: &'static str, reply: &Value) {
        let mut batch = self.0.lock().unwrap();
        batch.states[index] = state;
        batch.results[index] = reply.clone();
    }
    fn assigned(&self, index: usize, destination: Value) {
        let mut batch = self.0.lock().unwrap();
        batch.routes[index] = destination;
        batch.states[index] = "running";
    }
}

impl Drop for BatchGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().active = false;
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    id: String,
    allow: bool,
    // Ask for more time to read the request. Nothing runs yet.
    #[serde(default)]
    extend: bool,
}
struct Server {
    requests: requests::Requests,
    approvals: Mutex<std::collections::HashMap<String, std::sync::mpsc::Sender<Option<bool>>>>,
    profile: Profile,
    name: String,
    session: http::Session,
    launch: Mutex<String>,
    html: Vec<u8>,
    batch: Mutex<AgentBatch>,
    upstream: Slots,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Probe {
    model: String,
    key_revision: Option<u64>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum HarnessRequest {
    Read {
        model: String,
        key_revision: Option<u64>,
    },
    Save {
        model: String,
        key_revision: Option<u64>,
        settings: model_state::Settings,
    },
    Reset {
        model: String,
        key_revision: Option<u64>,
    },
    ClearReport {
        model: String,
        key_revision: Option<u64>,
    },
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    content: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
enum ReviewStage {
    Quality,
    Meaning,
    Recheck,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Chat {
    review_stage: Option<ReviewStage>,
    choice_stage: Option<work::ChoiceStage>,
    goal_index: Option<usize>,
    #[serde(default)]
    define_criteria: bool,
    #[serde(default)]
    infer_task: bool,
    #[serde(default)]
    edit_indices: Vec<usize>,
    request_id: Option<String>,
    #[serde(default)]
    pin_mode: bool,
    #[serde(default)]
    guidance: bool,
    #[serde(default)]
    guided: bool,
    image: Option<String>,
    documents: Option<String>,
    #[serde(default)]
    live_settings: bool,
    #[serde(default)]
    language: crate::language::Options,
    key_revision: Option<u64>,
    max_tokens: Option<u32>,
    stream_preference: Option<bool>,
    #[serde(default)]
    auto_continue: bool,
    model: String,
    prompt: String,
    history: Vec<Message>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Tasks {
    request_id: Option<String>,
    #[serde(default)]
    live_settings: bool,
    stream_preference: Option<bool>,
    #[serde(default)]
    auto_continue: bool,
    batch_id: Option<u32>,
    #[serde(default)]
    language: crate::language::Options,
    key_revision: Option<u64>,
    max_tokens: Option<u32>,
    model: String,
    tasks: Vec<String>,
}

fn decode<T: DeserializeOwned>(body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|_| Error::message(400, "잘못된 JSON 요청입니다."))
}

fn validate_model(model: &str) -> Result<()> {
    if !model_state::valid_model_id(model) {
        return Err(Error::message(400, "모델 ID를 확인하세요."));
    }
    Ok(())
}

const APPROVAL_WAIT: Duration = Duration::from_secs(120);
const APPROVAL_EXTENSIONS: usize = 10;

// Silence is never consent: an expired, closed or cancelled request runs nothing.
fn decision(
    answer: &std::sync::mpsc::Receiver<Option<bool>>,
    wait: Duration,
    current: &dyn Fn() -> crate::Result<()>,
) -> crate::Result<bool> {
    use std::sync::mpsc::RecvTimeoutError::Timeout;
    let mut deadline = Instant::now() + wait;
    let mut extensions = 0;
    while Instant::now() < deadline {
        current()?;
        match answer.recv_timeout(Duration::from_millis(250).min(wait)) {
            Ok(Some(value)) => return Ok(value),
            Ok(None) if extensions < APPROVAL_EXTENSIONS => {
                extensions += 1;
                deadline = Instant::now() + wait;
            }
            Ok(None) | Err(Timeout) => continue,
            Err(_) => break,
        }
    }
    Err("승인 시간 초과 또는 중단 · 도구를 실행하지 않았습니다.".into())
}

#[test]
fn an_unanswered_approval_expires_without_consent() {
    use std::sync::mpsc::channel;
    assert_eq!(APPROVAL_WAIT, Duration::from_secs(120));
    // At least ten extensions, as WCAG 2.2.1 asks for.
    assert_eq!(APPROVAL_EXTENSIONS, 10);
    let short = Duration::from_millis(40);
    let (tx, rx) = channel();
    let error = decision(&rx, short, &|| Ok(())).unwrap_err();
    assert!(error.contains("실행하지 않았습니다"));
    let stopped = decision(&rx, APPROVAL_WAIT, &|| Err("중단".into()));
    assert_eq!(stopped.unwrap_err(), "중단");
    tx.send(Some(false)).unwrap();
    assert_eq!(decision(&rx, short, &|| Ok(())), Ok(false));
    // More time is granted a limited number of times and is not consent. Each
    // request comes within the wait, and still the last ones change nothing.
    let started = Instant::now();
    let wait = Duration::from_millis(400);
    let asking = tx.clone();
    let person = thread::spawn(move || {
        for _ in 0..40 {
            thread::sleep(Duration::from_millis(100));
            let _ = asking.send(None);
        }
    });
    assert!(decision(&rx, wait, &|| Ok(())).is_err());
    // Ten requests take about one second. After them only one wait is left.
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(started.elapsed() > Duration::from_millis(1000));
    person.join().unwrap();
    while rx.try_recv().is_ok() {}
    let later = tx.clone();
    thread::spawn(move || {
        // Wide margins, because a busy CI machine wakes threads late.
        thread::sleep(Duration::from_millis(1200));
        later.send(None).unwrap();
        thread::sleep(Duration::from_millis(1400));
        later.send(Some(true)).unwrap();
    });
    let extended = decision(&rx, Duration::from_secs(2), &|| Ok(()));
    assert_eq!(extended, Ok(true));
    drop(tx);
    assert!(decision(&rx, APPROVAL_WAIT, &|| Ok(())).is_err());
}

fn valid_prompt(value: &str) -> bool {
    value.len() <= MAX_PROMPT_BYTES && !value.trim().is_empty()
}

fn upstream_error(message: String) -> Error {
    Error(502, message.into())
}

impl Server {
    fn check_request(
        &self,
        running: &requests::Running<'_>,
        provider: &Arc<Router>,
    ) -> crate::Result<()> {
        if !running.active() {
            return Err(crate::failure::CANCELLED.into());
        }
        if !self.profile.provider_is_current(provider) {
            return Err(KEY_CHANGED.into());
        }
        Ok(())
    }
    fn upstream_slot(&self) -> Result<Slot> {
        self.upstream
            .take()
            .ok_or_else(|| Error::message(503, "요청이 많습니다. 잠시 후 다시 시도하세요."))
    }

    // Each launch address works once. A new one is shown in the terminal so the
    // user can still move to another browser.
    fn sign_in(&self, key: &str, signed_in: bool) -> Response {
        if signed_in {
            return Response::start_session(None);
        }
        let mut launch = self.launch.lock().unwrap();
        if !http::matches_token(key.as_bytes(), launch.as_bytes()) {
            return Response::locked();
        }
        let Ok(next) = secret() else {
            return Response::locked();
        };
        *launch = next;
        eprintln!(
            "브라우저를 연결했습니다. 다른 브라우저에서 열 때 쓸 주소: {}/?key={launch}",
            self.session.origin
        );
        Response::start_session(Some(&self.session))
    }

    fn route(&self, request: Request) -> Result<Response> {
        let json = match (request.method, request.path.as_str()) {
            (Method::Get, path) if path.starts_with("/?key=") => {
                return Ok(self.sign_in(&path["/?key=".len()..], request.signed_in));
            }
            (Method::Get, "/" | "/index.html") if !request.signed_in => {
                return Ok(Response::locked());
            }
            (Method::Get, "/" | "/index.html") => {
                return Ok(Response::content(
                    "text/html; charset=utf-8",
                    self.html.clone(),
                ));
            }
            (Method::Get, "/load.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/load.js").as_slice(),
                ));
            }
            (Method::Get, "/guidance.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/guidance.js").as_slice(),
                ));
            }
            (Method::Get, "/task-engine.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/task-engine.js").as_slice(),
                ));
            }
            (Method::Get, "/office.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/office.js").as_slice(),
                ));
            }
            (Method::Get, "/grounding.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/grounding.js").as_slice(),
                ));
            }
            (Method::Get, "/artifacts.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/artifacts.js").as_slice(),
                ));
            }
            (Method::Get, "/quality.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/quality.js").as_slice(),
                ));
            }
            (Method::Get, "/answers.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/answers.js").as_slice(),
                ));
            }
            (Method::Get, "/files.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/files.js").as_slice(),
                ));
            }
            (Method::Get, "/turns.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/turns.js").as_slice(),
                ));
            }
            (Method::Get, "/conversations.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/conversations.js").as_slice(),
                ));
            }
            (Method::Get, "/cloud.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/cloud.js").as_slice(),
                ));
            }
            (Method::Get, "/workspace.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/workspace.js").as_slice(),
                ));
            }
            (Method::Get, "/workspace.css") => {
                return Ok(Response::content(
                    "text/css; charset=utf-8",
                    include_bytes!("../ui/workspace.css").as_slice(),
                ));
            }
            (Method::Get, "/desk.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/desk.js").as_slice(),
                ));
            }
            (Method::Get, "/desk.css") => {
                return Ok(Response::content(
                    "text/css; charset=utf-8",
                    include_bytes!("../ui/desk.css").as_slice(),
                ));
            }
            (Method::Get, "/personal.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/personal.js").as_slice(),
                ));
            }
            (Method::Get, "/personal-language.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/personal-language.js").as_slice(),
                ));
            }
            (Method::Get, "/personal.css") => {
                return Ok(Response::content(
                    "text/css; charset=utf-8",
                    include_bytes!("../ui/personal.css").as_slice(),
                ));
            }
            (Method::Get, "/vendor/marked.umd.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/vendor/marked.umd.js").as_slice(),
                ));
            }
            (Method::Get, "/vendor/purify.min.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/vendor/purify.min.js").as_slice(),
                ));
            }
            (Method::Get, "/vendor/pdf.min.mjs") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/vendor/pdf.min.mjs").as_slice(),
                ));
            }
            (Method::Get, "/vendor/pdf.worker.min.mjs") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/vendor/pdf.worker.min.mjs").as_slice(),
                ));
            }
            (Method::Get, "/vendor/pdfjs-dist-LICENSE.txt") => {
                return Ok(Response::content(
                    "text/plain; charset=utf-8",
                    include_bytes!("../ui/vendor/pdfjs-dist-LICENSE.txt").as_slice(),
                ));
            }
            (Method::Get, "/vendor/marked-LICENSE.txt") => {
                return Ok(Response::content(
                    "text/plain; charset=utf-8",
                    include_bytes!("../ui/vendor/marked-LICENSE.txt").as_slice(),
                ));
            }
            (Method::Get, "/vendor/dompurify-LICENSE.txt") => {
                return Ok(Response::content(
                    "text/plain; charset=utf-8",
                    include_bytes!("../ui/vendor/dompurify-LICENSE.txt").as_slice(),
                ));
            }
            (Method::Get, "/style.css") => {
                return Ok(Response::content("text/css; charset=utf-8", CSS));
            }
            (Method::Get, "/app-icon.png") => {
                return Ok(Response::content("image/png", APP_ICON));
            }
            (Method::Get, "/fold.png") => {
                return Ok(Response::content("image/png", FOLD));
            }
            (Method::Get, "/icons.js") => {
                return Ok(Response::content("text/javascript; charset=utf-8", ICONS));
            }
            (Method::Get, "/app.js") => {
                return Ok(Response::content("text/javascript; charset=utf-8", APP));
            }
            (Method::Get, "/lucide-LICENSE.txt") => {
                return Ok(Response::content("text/plain; charset=utf-8", LICENSE));
            }
            (Method::Get, "/extensions.js") => {
                return Ok(Response::content(
                    "text/javascript; charset=utf-8",
                    include_bytes!("../ui/extensions.js").as_slice(),
                ));
            }
            (method, "/api/extensions/manage") => {
                let _slot = self.upstream_slot()?;
                let edit = if method == Method::Post {
                    Some(decode(&request.body)?)
                } else {
                    None
                };
                crate::extensions::managed::manage(&self.name, edit)
                    .map_err(|e| Error(400, e.into()))?
            }
            (Method::Post, "/api/extensions/approval") => {
                let decision: Decision = decode(&request.body)?;
                let mut waiting = self.approvals.lock().unwrap();
                let sender = if decision.extend {
                    waiting.get(&decision.id).cloned()
                } else {
                    waiting.remove(&decision.id)
                };
                drop(waiting);
                let sender = sender
                    .ok_or_else(|| Error::message(409, "이미 처리했거나 만료된 요청입니다."))?;
                sender
                    .send((!decision.extend).then_some(decision.allow))
                    .map_err(|_| Error::message(409, "승인 시간 초과"))?;
                json!({"ok":true})
            }
            (Method::Get, "/api/extensions") => {
                let _slot = self.upstream_slot()?;
                Registry::load(&self.name, None, &|| Ok(()))
                    .map_err(upstream_error)?
                    .info()
            }
            (method, "/api/servers") => {
                let _slot = self.upstream_slot()?;
                let post = method == Method::Post;
                self.profile.servers(post.then_some(&request.body))?
            }
            (Method::Post, "/api/cancel") => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Cancel {
                    id: String,
                }
                let cancel: Cancel = decode(&request.body)?;
                json!({"cancelled":self.requests.cancel(&cancel.id)})
            }
            (method, "/api/templates") => templates::handle(
                &self.name,
                (method == Method::Post).then_some(request.body.as_slice()),
            )?,
            (method, "/api/conversations") => conversations::handle(
                &self.name,
                conversations::Scope::Work,
                (method == Method::Post).then_some(request.body.as_slice()),
            )?,
            (method, "/api/personal/conversations") => conversations::handle(
                &self.name,
                conversations::Scope::Personal,
                (method == Method::Post).then_some(request.body.as_slice()),
            )?,
            (method, "/api/personal") => personal::handle(
                &self.name,
                (method == Method::Post).then_some(request.body.as_slice()),
            )?,
            (Method::Get, "/api/status") => self.profile.status(),
            (Method::Get, "/api/optimization") => optimization::status(&self.name),
            (Method::Post, "/api/optimization") => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Preference {
                    enabled: bool,
                }
                let pref: Preference = decode(&request.body)?;
                optimization::configure(&self.name, pref.enabled)
                    .map_err(|e| Error(500, e.into()))?;
                optimization::status(&self.name)
            }
            (Method::Get, "/api/load") => {
                if self.name != "local" {
                    return Err(Error::message(404, "폐쇄망 전용 메뉴입니다."));
                }
                let _slot = self.upstream_slot()?;
                self.profile.listing_provider()?.0.live_load()
            }
            (method, "/api/models") => {
                let _slot = self.upstream_slot()?;
                let (provider, revision) = match (&self.profile, method) {
                    (Profile::Local(_), Method::Get) => self.profile.listing_provider()?,
                    #[cfg(feature = "cloud")]
                    (Profile::Cloud(state), Method::Post) => {
                        // Pin the confirmed destination before any outbound I/O. A different
                        // tab may have switched providers since the user saw the notice.
                        #[derive(Deserialize)]
                        #[serde(rename_all = "camelCase", deny_unknown_fields)]
                        struct Destination {
                            provider: Cloud,
                            key_revision: u64,
                        }
                        let choice: Destination = decode(&request.body)?;
                        let state = state.lock().unwrap();
                        state.check(Some(choice.key_revision))?;
                        let (service, router) = state.connection()?;
                        if service != choice.provider {
                            return Err(Error::message(409, KEY_CHANGED));
                        }
                        (router, state.revision)
                    }
                    #[cfg(feature = "cloud")]
                    (Profile::Cloud(_), _) => {
                        return Err(Error::message(409, "먼저 API 연결을 확인해 주세요."));
                    }
                    _ => return Err(Error::message(404, "요청 경로를 찾을 수 없습니다.")),
                };
                let catalog = provider.catalog().map_err(upstream_error)?;
                let mut result = json!({"models":catalog.keys().collect::<Vec<_>>()});
                if catalog.values().any(|v| *v != tokens::Limits::default()) {
                    result["limits"] = json!(&catalog);
                }
                if self.name == "local"
                    && let Ok(id) = crate::app_env::var("DEFAULT_MODEL")
                    && catalog.contains_key(&id)
                {
                    result["defaultModel"] = json!(id);
                }
                result["keyRevision"] = json!(revision);
                if !self.profile.provider_is_current(&provider) {
                    return Err(Error::message(409, KEY_CHANGED));
                }
                result
            }
            (Method::Get, "/api/agents") => self.batch.lock().unwrap().snapshot(),
            (Method::Post, "/api/agents/progress") => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Progress {
                    id: String,
                    #[serde(default)]
                    known: Vec<usize>,
                }
                let Progress { id, known } = decode(&request.body)?;
                self.requests.progress(&id, &known)
            }
            (Method::Post, "/api/key") => self.profile.update_key(&request.body)?,
            // The browser asks for this only right after the user saves or picks a key.
            #[cfg(feature = "cloud")]
            (Method::Post, "/api/key/check") => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Check {
                    key_revision: u64,
                }
                let Check { key_revision } = decode(&request.body)?;
                if !matches!(self.profile, Profile::Cloud(_)) {
                    return Err(Error::message(404, "Vibdle API 전용 설정입니다."));
                }
                let router = self.profile.request_provider(Some(key_revision))?;
                let mut result = router.check_key().map_err(upstream_error)?;
                if !self.profile.provider_is_current(&router) {
                    return Err(Error::message(409, KEY_CHANGED));
                }
                result["keyRevision"] = json!(key_revision);
                result
            }
            #[cfg(feature = "cloud")]
            (Method::Post, "/api/selection") => match &self.profile {
                Profile::Cloud(state) => state.lock().unwrap().select_model(&request.body)?,
                Profile::Local(_) => {
                    return Err(Error::message(404, "Vibdle API 전용 설정입니다."));
                }
            },
            (Method::Post, "/api/chat") => self.chat(
                self.prepare_chat(&request.body)?,
                false,
                work::Mode::Basic,
                &mut |_| Ok(()),
            )?,
            (Method::Post, "/api/harness") => self.harness(&request.body)?,
            (Method::Post, "/api/diagnose") => self.probe(&request.body, true)?,
            (Method::Post, "/api/probe") => self.probe(&request.body, false)?,
            (Method::Post, "/api/agents") => self.agents(&request.body)?,
            _ => return Err(Error::message(404, "요청 경로를 찾을 수 없습니다.")),
        };
        Ok(Response::json(json))
    }

    // Reject a stale destination before sending even a streaming 200 header.
    // All later checks bind to this exact router, including compatibility retries.
    fn prepare_chat(&self, body: &[u8]) -> Result<(Chat, Arc<Router>)> {
        let chat: Chat = decode(body)?;
        let provider = self.profile.request_provider(chat.key_revision)?;
        Ok((chat, provider))
    }

    fn chat(
        &self,
        (chat, provider): (Chat, Arc<Router>),
        stream: bool,
        mode: work::Mode,
        emit: &mut dyn FnMut(Value) -> crate::Result<()>,
    ) -> Result<Value> {
        let Chat {
            review_stage,
            choice_stage,
            goal_index,
            define_criteria,
            infer_task,
            edit_indices,
            request_id,
            pin_mode,
            guidance,
            guided,
            image,
            documents,
            live_settings,
            language,
            model,
            key_revision: _,
            max_tokens,
            stream_preference,
            auto_continue,
            prompt,
            history,
        } = chat;
        let running = self.requests.start(request_id)?;
        if review_stage.is_some()
            && (mode != work::Mode::Basic
                || !pin_mode
                || guidance
                || guided
                || stream
                || image.is_some()
                || documents.is_some()
                || live_settings
                || auto_continue
                || !history.is_empty()
                || choice_stage.is_some())
        {
            return Err(Error::message(
                400,
                "검토는 도구와 첨부가 없는 단일 요청만 지원합니다.",
            ));
        }
        if let Some(stage) = &choice_stage
            && (!guidance
                || mode != work::Mode::Basic
                || !pin_mode
                || stream
                || image.is_some()
                || documents.is_some()
                || !stage.valid(history.is_empty()))
        {
            return Err(Error::message(
                400,
                "선택지는 질문과 대화 내용으로만 요청할 수 있습니다.",
            ));
        }
        if let Some(url) = &image
            && (mode != work::Mode::Basic
                || url.len() > 800_000
                || !url
                    .strip_prefix("data:image/jpeg;base64,")
                    .is_some_and(|b| {
                        b.starts_with("/9j/")
                            && b.bytes().all(|c| {
                                c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=')
                            })
                    }))
        {
            return Err(Error::message(
                400,
                "이미지 형식과 크기를 확인하고 도구 없이 답변을 선택해 주세요.",
            ));
        }
        validate_model(&model)?;
        if !valid_prompt(&prompt)
            || prompt.len() + documents.as_deref().map_or(0, str::len) > MAX_PROMPT_BYTES
        {
            return Err(Error::message(
                400,
                "메시지가 비어 있거나 크기 제한을 초과했습니다.",
            ));
        }
        let (completed, unfinished) = history.as_chunks::<2>();
        if !unfinished.is_empty()
            || completed.iter().any(|pair| {
                pair[0].role != Role::User
                    || pair[1].role != Role::Assistant
                    || pair.iter().any(|message| {
                        message.content.len() > MAX_REPLY_BYTES || message.content.trim().is_empty()
                    })
            })
        {
            return Err(Error::message(400, "완료된 대화 기록만 보낼 수 있습니다."));
        }
        let _slot = self.upstream_slot()?;
        let history: Vec<_> = completed[completed.len().saturating_sub(8)..]
            .iter()
            .flatten()
            .map(|message| json!(message))
            .collect();
        let current = || self.check_request(&running, &provider);
        current().map_err(|e| Error(409, e.into()))?;
        let budget = tokens::validate(max_tokens.unwrap_or(tokens::DEFAULT))
            .map_err(|e| Error(400, e.into()))?;
        let first_use = optimization::FirstUse::new(&self.name, &provider, &current);
        let dispatch = model_state::Dispatch {
            live_settings,
            first_use: first_use.as_ref(),
            router: &provider,
            profile: &self.name,
            requested: &model,
            cli: false,
            common: model_state::Settings {
                mode: mode.into(),
                language,
                preferences: model_state::Preferences {
                    max_tokens: budget,
                    stream: stream_preference.unwrap_or(stream),
                    auto: auto_continue,
                },
            },
        };
        let mut assignment = dispatch.assign_for(image.is_some()).map_err(|error| {
            if error == crate::routing::NO_IMAGE {
                Error::message(400, crate::routing::NO_IMAGE)
            } else {
                upstream_error(error)
            }
        })?;
        // A saved Basic recommendation must not silently discard selected extensions.
        if pin_mode
            || image.is_some()
            || (live_settings
                && mode != work::Mode::Basic
                && assignment.settings.mode.main() == work::Mode::Basic
                && (crate::extensions::tagged(&prompt).next().is_some()
                    || crate::extensions::managed::has_auto(&self.name)))
        {
            assignment.settings.mode = mode.into();
            if dispatch.automatic()
                && let Some(info) = &mut assignment.route.info
            {
                info["harness"]["settings"]["mode"] = json!(assignment.settings.mode);
            }
        }
        let route = &assignment.route;
        let mode = assignment.settings.mode.main();
        let stream = stream && assignment.settings.preferences.stream;
        current().map_err(|e| Error(409, e.into()))?;
        if dispatch.automatic() {
            emit(json!({"route":route.info})).map_err(upstream_error)?;
        }
        let mut emit = |frame: Value| {
            current()?;
            emit(frame)
        };
        let mut engine = assignment.engine(&prompt, &history, &current);
        engine.image = image.as_deref();
        engine.guidance = guidance;
        engine.guided = guided;
        let infer = infer_task
            && !guided
            && guidance
            && define_criteria
            && !history.is_empty()
            && choice_stage.is_none()
            && documents.is_none()
            && image.is_none();
        let start = goal_index
            .filter(|i| (guided || infer) && *i < history.len() / 2)
            .unwrap_or(0);
        let mut task_history = if guided || infer {
            &history[start * 2..]
        } else {
            &[]
        };
        // Keep authored corrections distinct from suggestions. These are
        // indices into the normal, consented conversation, never extra text.
        engine.task.edits = task_history
            .iter()
            .step_by(2)
            .filter_map(|v| v["content"].as_str())
            .chain(std::iter::once(prompt.as_str()))
            .enumerate()
            .filter(|(i, _)| *i > 0 && edit_indices.contains(&(start + i)))
            .map(|(_, s)| s.to_owned())
            .collect();
        let plan_checks = define_criteria
            && guidance
            && choice_stage.is_none()
            && review_stage.is_none()
            && image.is_none()
            && crate::extensions::tagged(&prompt).next().is_none();
        let check_usage = if plan_checks {
            emit(json!({"stage":"AI가 요청에서 완료 조건을 정하고 있어요"}))
                .map_err(upstream_error)?;
            let usage = engine.define_criteria(task_history, &prompt, documents.is_some(), infer);
            current().map_err(|e| Error(409, e.into()))?;
            usage
        } else {
            None
        };
        if infer && !engine.task.continued {
            task_history = &[];
            engine.task.edits.clear();
        }
        engine.task.goal = task_history
            .first()
            .and_then(|v| v["content"].as_str())
            .unwrap_or(&prompt)
            .to_owned();
        // An explicit tag must come from the user's instruction, never a file.
        let combined;
        let prompt = if let Some(text) = documents {
            engine.instruction = Some(&prompt);
            combined = prompt.clone() + &text;
            &combined
        } else {
            &prompt
        };
        // Direction choices never invoke the planner, tools or answer generator.
        let mut output = if let Some(stage) = review_stage {
            use crate::provider::Auxiliary;
            engine
                .review_text(
                    prompt,
                    match stage {
                        ReviewStage::Meaning => Auxiliary::Meaning,
                        ReviewStage::Quality => Auxiliary::Review,
                        ReviewStage::Recheck => Auxiliary::Recheck,
                    },
                )
                .map_err(upstream_error)?
        } else if choice_stage.is_some() {
            json!({"calls":[]})
        } else if mode != work::Mode::Basic {
            let batch = BatchGuard::start(running.batch(&self.batch), 0)?;
            engine
                .run(&history, prompt, mode, stream, &mut |mut frame| {
                    if frame.get("approval").is_some() {
                        let id = format!(
                            "{:032x}",
                            getrandom::u64().map_err(|_| "승인 요청 생성 실패")?
                        );
                        let (tx, rx) = std::sync::mpsc::channel();
                        frame["approvalId"] = json!(id);
                        self.approvals.lock().unwrap().insert(id.clone(), tx);
                        let answer =
                            emit(frame).and_then(|_| decision(&rx, APPROVAL_WAIT, &current));
                        self.approvals.lock().unwrap().remove(&id);
                        return if answer? {
                            Ok(())
                        } else {
                            Err("승인하지 않아 도구를 실행하지 않았습니다.".into())
                        };
                    }
                    if frame["waitingMs"].is_u64() {
                        return Ok(());
                    }
                    if let Some(plan) = frame["plan"].as_array() {
                        let mut state = batch.0.lock().unwrap();
                        state.states = vec!["queued"; plan.len()];
                        state.routes = vec![Value::Null; plan.len()];
                    }
                    if frame["reviewing"] == true {
                        frame["assignment"] = route.destination();
                    }
                    if let Some(i) = frame["index"].as_u64() {
                        let state = match frame["state"].as_str() {
                            Some("running") => "running",
                            Some("done") => "done",
                            Some("truncated") => "truncated",
                            Some("skipped") => "skipped",
                            _ => "error",
                        };
                        if state == "running" {
                            batch.assigned(i as usize, frame["assignment"].clone());
                        } else {
                            batch.set(i as usize, state);
                        }
                    }
                    emit(frame)
                })
                .map_err(upstream_error)?
        } else {
            engine
                .answer(&history, prompt, stream, &mut |mut frame| {
                    if frame["waitingMs"].is_u64() {
                        frame["stage"] = json!("모델의 첫 응답을 기다리고 있어요");
                    }
                    emit(frame)
                })
                .map_err(upstream_error)?
        };
        if guidance {
            // The browser can reference an existing exchange, never supply
            // an additional system message, document or privileged instruction.

            engine
                .finish_guidance(
                    if choice_stage.is_some() {
                        &history[start * 2..]
                    } else {
                        task_history
                    },
                    engine.instruction.unwrap_or(prompt),
                    &mut output,
                    choice_stage.as_ref(),
                    &mut emit,
                )
                .map_err(upstream_error)?;
            engine
                .screen_options(
                    task_history,
                    engine.instruction.unwrap_or(prompt),
                    &mut output,
                    choice_stage.as_ref(),
                    &mut emit,
                )
                .map_err(upstream_error)?;
        }
        if plan_checks {
            if infer {
                output["continuedTask"] = json!(engine.task.continued);
            }
            engine.record_criteria(&mut output, check_usage);
        }
        route.annotate(&mut output);
        Ok(output)
    }

    fn harness(&self, body: &[u8]) -> Result<Value> {
        use HarnessRequest::*;
        let action: HarnessRequest = decode(body)?;
        let (model, revision) = match &action {
            Read {
                model,
                key_revision,
            }
            | Save {
                model,
                key_revision,
                ..
            }
            | Reset {
                model,
                key_revision,
            }
            | ClearReport {
                model,
                key_revision,
            } => (model, key_revision),
        };
        validate_model(model)?;
        let storage_error = |e: String| Error(500, e.into());
        let router = match (&self.profile, revision) {
            #[cfg(feature = "cloud")]
            (Profile::Cloud(state), revision) => {
                let session = state.lock().unwrap();
                session.check(*revision)?;
                session.connection()?.1
            }
            (Profile::Local(_), revision) => self.profile.request_provider(*revision)?,
        };
        let store = model_state::Store::new(&self.name, &router, model).map_err(storage_error)?;
        match action {
            Read { .. } => return Ok(json!(store.read().map_err(storage_error)?)),
            Save { settings, .. } => {
                tokens::validate(settings.preferences.max_tokens)
                    .map_err(|e| Error(400, e.into()))?;
                store.save_settings(Some(settings))
            }
            Reset { .. } => store.save_settings(None),
            ClearReport { .. } => store.clear_report(),
        }
        .map_err(storage_error)?;
        Ok(json!({"ok":true}))
    }

    fn probe(&self, body: &[u8], full: bool) -> Result<Value> {
        let Probe {
            model,
            key_revision,
        } = decode(body)?;
        validate_model(&model)?;
        let provider = self.profile.request_provider(key_revision)?;
        let _slot = self.upstream_slot()?;
        if provider.pooled() && crate::routing::is_auto(&model) {
            return Err(Error::message(400, "진단할 모델 ID를 직접 선택하세요."));
        }
        // A full diagnosis reads its own catalog in an isolated session.
        let limits = if full {
            Default::default()
        } else {
            provider.model_limits(&model)
        };
        let route = provider.route(&model, limits).map_err(upstream_error)?;
        if full {
            let _guard = BatchGuard::start(&self.batch, 0)?;
            let current = || self.profile.provider_is_current(&provider);
            if !current() {
                return Err(Error::message(409, KEY_CHANGED));
            }
            let report =
                work::diagnostics::run(route.provider(), &self.name, &model, &current, |catalog| {
                    provider.remember_catalog(catalog);
                });
            if !current() {
                return Err(Error::message(409, KEY_CHANGED));
            }
            let mut report = report.map_err(upstream_error)?;
            route.annotate(&mut report);
            model_state::remember(&self.name, &provider, &mut report);
            return Ok(report);
        }
        let probe = harness::probe(&model, route.limits.cap_output(2048), |body| {
            route.provider().checked_probe(body, &|| {
                self.profile
                    .provider_is_current(&provider)
                    .then_some(())
                    .ok_or_else(|| KEY_CHANGED.into())
            })
        });
        if !self.profile.provider_is_current(&provider) {
            return Err(Error::message(409, KEY_CHANGED));
        }
        probe.map_err(upstream_error)?;
        Ok(json!({ "ok": true }))
    }

    fn agents(&self, body: &[u8]) -> Result<Value> {
        let Tasks {
            request_id,
            live_settings,
            stream_preference,
            auto_continue,
            batch_id,
            language,
            model,
            tasks,
            key_revision,
            max_tokens,
        } = decode(body)?;
        let running = self.requests.start(request_id)?;
        let requested = tokens::validate(max_tokens.unwrap_or(tokens::DEFAULT))
            .map_err(|m| Error(400, m.into()))?;
        validate_model(&model)?;
        agents::validate_batch(&tasks).map_err(|e| Error(400, e.into()))?;
        let provider = self.profile.request_provider(key_revision)?;
        let _slot = self.upstream_slot()?;
        let batch = BatchGuard::start(running.batch(&self.batch), tasks.len())?;
        let current = || self.check_request(&running, &provider);
        let first_use = optimization::FirstUse::new(&self.name, &provider, &current);
        batch.0.lock().unwrap().batch_id = batch_id;
        let results = agents::run_indexed(&tasks, |index, task| {
            let skip = |error: String| {
                batch.set(index, "skipped");
                json!({"error":error,"skipped":true})
            };
            let _permit = match agents::permit(current) {
                Ok(lock) => lock,
                Err(error) => return skip(error),
            };
            let dispatch = model_state::Dispatch {
                live_settings,
                first_use: first_use.as_ref(),
                router: &provider,
                profile: &self.name,
                requested: &model,
                cli: false,
                common: model_state::Settings {
                    mode: model_state::Mode::Agents,
                    language,
                    preferences: model_state::Preferences {
                        max_tokens: requested,
                        stream: stream_preference.unwrap_or(true),
                        auto: auto_continue,
                    },
                },
            };
            let assignment = match dispatch.assign() {
                Ok(r) => r,
                Err(error) => {
                    batch.set(index, "error");
                    return json!({"error":error});
                }
            };
            if let Err(error) = current() {
                return skip(error);
            }
            batch.assigned(index, assignment.route.destination());
            let engine = assignment.engine(task, &[], &current);
            match engine.answer(&[], task, false, &mut |_| Ok(())) {
                Ok(mut reply) => {
                    assignment.route.annotate(&mut reply);
                    batch.finished(
                        index,
                        if reply["truncated"] == true {
                            "truncated"
                        } else {
                            "done"
                        },
                        &reply,
                    );
                    reply
                }
                Err(error) => {
                    batch.set(index, "error");
                    json!({ "error": error })
                }
            }
        });
        Ok(json!({ "results": results, "routes":batch.0.lock().unwrap().routes }))
    }
}

#[cfg(target_os = "macos")]
fn open_browser(url: &str) -> bool {
    std::process::Command::new("/usr/bin/open")
        .env_remove("OPENROUTER_API_KEY")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("GEMINI_API_KEY")
        .env_remove("VIBDLE_LOCAL_API_KEY")
        .env_remove("RIZZ_LOCAL_API_KEY")
        .arg(url)
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(windows)]
fn open_browser(url: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        System::Com::{
            COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
        },
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };

    let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
    // The argument points to a valid NUL-terminated URL until ShellExecuteW returns.
    unsafe {
        let initialization = CoInitializeEx(
            null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        );
        let result = ShellExecuteW(
            null_mut(),
            null(),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
        if initialization >= 0 {
            CoUninitialize();
        }
        result as isize > 32
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn open_browser(_url: &str) -> bool {
    false
}

fn secret() -> crate::Result<String> {
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| "UI 세션 초기화 실패")?;
    let mut text = String::with_capacity(random.len() * 2);
    for byte in random {
        write!(text, "{byte:02x}").unwrap();
    }
    Ok(text)
}

pub fn serve(profile: &str, open: bool) -> crate::Result<()> {
    let profile = Profile::open(profile)?;
    let name = match &profile {
        Profile::Local(_) => "local",
        #[cfg(feature = "cloud")]
        Profile::Cloud(_) => "openrouter",
    }
    .to_owned();
    let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| "UI 포트 열기 실패")?;
    let address = socket.local_addr().map_err(|_| "UI 주소 확인 실패")?;
    let (host, port) = (address.to_string(), address.port());
    let origin = format!("http://{host}");
    let token = secret()?;
    let html = HTML.replace("__VIBDLE_TOKEN__", &token).into_bytes();
    let server = Arc::new(Server {
        requests: requests::Requests::default(),
        approvals: Mutex::default(),
        name,
        profile,
        session: http::Session {
            cookie_name: format!("vibdle-{port}"),
            host,
            origin,
            token,
            cookie: secret()?,
        },
        launch: Mutex::new(secret()?),
        html,
        batch: Mutex::new(AgentBatch::default()),
        upstream: Slots::new(8),
    });
    let url = format!(
        "{}/?key={}",
        server.session.origin,
        server.launch.lock().unwrap()
    );
    println!("{url}");
    io::stdout().flush().map_err(|_| "UI 주소 출력 실패")?;
    if open && !open_browser(&url) {
        eprintln!("브라우저에서 위 주소를 직접 여세요.");
    }
    // Leave capacity for status polling while model requests are in flight.
    let connections = Slots::new(32);
    for stream in socket.incoming() {
        let Ok(mut stream) = stream else { continue };
        let Some(slot) = connections.take() else {
            continue;
        };
        let server = Arc::clone(&server);
        let _ = thread::Builder::new().spawn(move || {
            let _slot = slot;
            let response = Request::read(&mut stream, &server.session);
            match response {
                Ok(request)
                    if request.method == Method::Post
                        && matches!(
                            request.path.as_str(),
                            "/api/chat/stream"
                                | "/api/work"
                                | "/api/work/stream"
                                | "/api/deep"
                                | "/api/deep/stream"
                        ) =>
                {
                    let chat = match server.prepare_chat(&request.body) {
                        Ok(chat) => chat,
                        Err(error) => {
                            return Response::write(Err(error), &mut stream).unwrap_or(());
                        }
                    };
                    let _ = http::stream(&mut stream, |emit| {
                        server.chat(
                            chat,
                            request.path.ends_with("/stream"),
                            match request.path.as_str() {
                                "/api/deep" | "/api/deep/stream" => work::Mode::Deep,
                                "/api/work" | "/api/work/stream" => work::Mode::Auto,
                                _ => work::Mode::Basic,
                            },
                            emit,
                        )
                    });
                }
                other => {
                    let _ = Response::write(
                        other.and_then(|request| server.route(request)),
                        &mut stream,
                    );
                }
            }
        });
    }
    Ok(())
}
