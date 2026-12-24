//! Private OpenAI-compatible servers. Only discovery and load checks fan out.
//! Reserve a destination before sending prompts. Never replay a generation.
use crate::{
    Result, model_state,
    provider::Provider,
    tokens::{Catalog, Limits},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

pub const AUTO: &str = "@vibdle-auto";
pub const NO_IMAGE: &str = "이 모델은 이미지를 읽을 수 없어요. 이미지 지원 모델을 선택해 주세요.";

pub fn is_auto(model: &str) -> bool {
    matches!(model, AUTO | "@rizz-auto")
}
const FILE: &str = "servers-v1.json";
// Every question would otherwise wait for a server that no longer answers.
const SILENCE: Duration = Duration::from_secs(10);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerSpec {
    name: String,
    url: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    requires_key: bool,
    #[serde(default, skip_serializing)]
    key: Option<String>,
}
struct Node {
    spec: ServerSpec,
    client: Result<Provider>,
    active: Arc<AtomicUsize>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
struct Load {
    waiting: usize,
    running: usize,
}

fn metrics(text: &str) -> Option<Load> {
    let mut totals = [None::<usize>; 2];
    for line in text.lines().map(str::trim).filter(|s| !s.starts_with('#')) {
        let end = line.find(['{', ' ', '\t']).unwrap_or(line.len());
        let index = match &line[..end] {
            "vllm:num_requests_waiting" | "sglang:num_queue_reqs" => 0,
            "vllm:num_requests_running" | "sglang:num_running_reqs" => 1,
            _ => continue,
        };
        let rest = &line[end..];
        let rest = if rest.starts_with('{') {
            rest.rsplit_once('}')?.1
        } else {
            rest
        };
        let number = rest.split_whitespace().next()?.parse::<f64>().ok()?;
        if !number.is_finite() || !(0.0..=1e9).contains(&number) {
            return None;
        }
        totals[index] = Some(
            totals[index]
                .unwrap_or(0)
                .saturating_add(number.ceil() as usize),
        );
    }
    Some(Load {
        waiting: totals[0]?,
        running: totals[1]?,
    })
}

struct Sample {
    catalog: Result<Catalog>,
    // The listing of a busy server that did not answer in time. The server may
    // still generate, so its last known models remain usable as a fallback.
    known: Option<Catalog>,
    silent: Option<Silence>,
    load: Option<Load>,
    elapsed_ms: u128,
    baseline: usize,
}
#[derive(Clone, Copy)]
struct Silence {
    until: Instant,
    wait: Duration,
}
impl Sample {
    fn models(&self) -> Option<&Catalog> {
        self.catalog.as_ref().ok().or(self.known.as_ref())
    }
}
impl Node {
    fn load(&self) -> Option<Load> {
        self.client
            .as_ref()
            .ok()
            .and_then(Provider::metrics)
            .and_then(|s| metrics(&s))
    }

    fn inspect(&self, previous: Option<&Sample>) -> Sample {
        let start = Instant::now();
        let baseline = self.active.load(Ordering::Relaxed);
        let catalog = self
            .client
            .as_ref()
            .map_err(Clone::clone)
            .and_then(Provider::quick_catalog);
        let elapsed_ms = start.elapsed().as_millis();
        let load = catalog.is_ok().then(|| self.load()).flatten();
        let silent = catalog
            .as_ref()
            .is_err_and(|e| crate::failure::kind(e) == "timeout")
            .then(|| {
                let wait = previous
                    .and_then(|s| s.silent)
                    .map_or(SILENCE, |s| (s.wait * 2).min(SILENCE * 6));
                Silence {
                    until: Instant::now() + wait,
                    wait,
                }
            });
        let known = silent.and(previous).and_then(Sample::models).cloned();
        Sample {
            catalog,
            known,
            silent,
            load,
            elapsed_ms,
            baseline,
        }
    }
    fn auto_model<'a>(&'a self, models: &'a Catalog) -> Option<&'a str> {
        if self.spec.model.is_empty() {
            if models.len() == 1 {
                models.keys().next().map(String::as_str)
            } else {
                None
            }
        } else {
            models
                .contains_key(&self.spec.model)
                .then_some(&self.spec.model)
        }
    }
}
#[derive(Default)]
struct State {
    updated: Option<Instant>,
    samples: Vec<Sample>,
    next: usize,
}

pub struct Router {
    nodes: Vec<Node>,
    state: Mutex<State>,
    // A router belongs to exactly one connection and credential revision.
    // Pooled deployments use their own live per-node samples instead.
    single_catalog: Mutex<Option<Catalog>>,
    monitor: Mutex<Monitor>,
    scope: String,
    configured: bool,
    // The saved list could not be read. Nothing is contacted until the user
    // saves servers again, and the unreadable file is kept.
    damaged: Option<String>,
}

#[derive(Default)]
struct Monitor {
    updated: Option<Instant>,
    samples: Vec<(bool, Option<Load>)>,
}

pub struct Route<'a> {
    node: &'a Node,
    pub model: String,
    pub limits: Limits,
    pub info: Option<Value>,
}
impl Route<'_> {
    pub fn server(&self) -> &str {
        &self.node.spec.name
    }
    pub fn destination(&self) -> Value {
        json!({"server":self.server(),"model":self.model})
    }

    pub fn provider(&self) -> &Provider {
        self.node.client.as_ref().expect("selected available node")
    }
    pub fn annotate(&self, value: &mut Value) {
        if let Some(info) = &self.info {
            value["route"] = info.clone();
        }
    }
}
impl Drop for Route<'_> {
    fn drop(&mut self) {
        self.node.active.fetch_sub(1, Ordering::Relaxed);
    }
}

fn add_model(catalog: &mut Catalog, model: &str, limits: Limits) {
    let old = catalog.entry(model.to_string()).or_insert(limits);
    if old.image != limits.image {
        old.image = None;
    }
    old.context = old.context.into_iter().chain(limits.context).min();
    old.output = old.output.into_iter().chain(limits.output).min();
}

fn saved_servers(path: &std::path::Path) -> Result<Option<Router>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() < 131072 => (),
        _ => return Err("일반 파일이 아니거나 너무 큽니다.".into()),
    }
    let bytes = fs::read(path).map_err(|_| "파일 읽기 권한을 확인하세요.")?;
    let specs: Vec<ServerSpec> =
        serde_json::from_slice(&bytes).map_err(|_| "JSON 형식이 올바르지 않습니다.")?;
    if specs.is_empty() {
        return Ok(None);
    }
    Router::configure(specs, None).map(Some)
}

impl Router {
    pub fn single(provider: Provider) -> Self {
        let scope = provider.endpoint().to_string();
        let spec = ServerSpec {
            name: provider.server_name().into(),
            url: scope.trim_end_matches('/').into(),
            model: String::new(),
            requires_key: provider.key_configured(),
            key: None,
        };
        Self {
            nodes: vec![Node {
                spec,
                client: Ok(provider),
                active: Arc::default(),
            }],
            scope,
            configured: false,
            damaged: None,
            state: Mutex::default(),
            single_catalog: Mutex::default(),
            monitor: Mutex::default(),
        }
    }
    pub fn local() -> Result<Self> {
        let path = model_state::profile_dir("local")?.join(FILE);
        match saved_servers(&path) {
            Ok(None) => Provider::local().map(Self::single),
            Ok(Some(router)) => Ok(router),
            Err(reason) => Ok(Self {
                nodes: Vec::new(),
                state: Mutex::default(),
                single_catalog: Mutex::default(),
                monitor: Mutex::default(),
                scope: "damaged".into(),
                configured: true,
                damaged: Some(format!(
                    "저장된 서버 설정을 읽지 못했습니다. {reason} 원본 파일은 그대로 있습니다: {} · 파일을 고친 뒤 다시 실행하거나 서버를 새로 저장하세요. 새로 저장해도 원본은 같은 폴더에 보관합니다.",
                    path.display()
                )),
            }),
        }
    }
    pub fn configure(specs: Vec<ServerSpec>, old: Option<&Self>) -> Result<Self> {
        if specs.is_empty() {
            return Provider::local().map(Self::single);
        }
        if specs.len() > 16 {
            return Err("폐쇄망 서버는 최대 16대까지 등록할 수 있습니다.".into());
        }
        let mut nodes = vec![];
        let mut urls = HashSet::new();
        let mut names = HashSet::new();
        let default_url = crate::app_env::var("LOCAL_BASE_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:8000/v1".into());
        let default_url =
            reqwest::Url::parse(&format!("{}/", default_url.trim_end_matches('/'))).ok();
        for mut spec in specs {
            spec.name = spec.name.trim().into();
            spec.model = spec.model.trim().into();
            if spec.name.is_empty()
                || spec.name.len() > 120
                || spec.name.contains(char::is_control)
                || !names.insert(spec.name.clone())
            {
                return Err("중복되지 않는 서버 이름을 입력하세요.".into());
            }
            if is_auto(&spec.model)
                || spec.model.len() > 512
                || spec
                    .model
                    .contains(|c: char| c.is_whitespace() || c.is_control())
            {
                return Err("자동 선택에 사용할 모델 ID를 확인하세요.".into());
            }
            let url = reqwest::Url::parse(&format!("{}/", spec.url.trim().trim_end_matches('/')))
                .map_err(|_| "서버 URL을 확인하세요.")?;
            if url.as_str().len() > 2048 || !urls.insert(url.to_string()) {
                return Err("서버 주소가 중복되거나 너무 깁니다.".into());
            }
            spec.url = url.as_str().trim_end_matches('/').into();
            // Never send one host's credentials to a newly entered address.
            let previous = old.and_then(|prev| prev.nodes.iter().find(|n| n.spec.url == spec.url));
            let key = match spec.key.take() {
                Some(k) if k.is_empty() => None,
                Some(k) if k.len() <= 1024 && k.bytes().all(|b| b.is_ascii_graphic()) => Some(k),
                Some(_) => return Err("API 키 형식을 확인하세요.".into()),
                None => previous
                    .and_then(|n| n.client.as_ref().ok()?.session_token())
                    .or_else(|| {
                        (default_url.as_ref() == Some(&url))
                            .then(crate::provider::local_key)
                            .flatten()
                    }),
            };
            let has_key = key.is_some();
            let client = Provider::intranet(&spec.url, key);
            if old.is_some()
                && let Err(e) = &client
            {
                return Err(format!("{} · {e}", spec.name));
            }
            let client = if spec.requires_key && !has_key {
                Err("API 키를 다시 입력하세요.".into())
            } else {
                client
            };
            spec.requires_key = spec.requires_key || has_key;
            nodes.push(Node {
                spec,
                client,
                active: previous.map(|n| n.active.clone()).unwrap_or_default(),
            });
        }
        let mut urls: Vec<_> = urls.into_iter().collect();
        urls.sort();
        let scope = if urls.len() == 1 {
            urls.remove(0)
        } else {
            format!("pool:{}", json!(urls))
        };
        Ok(Self {
            nodes,
            state: Mutex::default(),
            single_catalog: Mutex::default(),
            monitor: Mutex::default(),
            scope,
            configured: true,
            damaged: None,
        })
    }
    pub fn persist(&self) -> Result<()> {
        let dir = model_state::profile_dir("local")?;
        fs::create_dir_all(&dir).map_err(|_| "서버 설정 폴더 생성 실패")?;
        let specs: Vec<_> = self
            .nodes
            .iter()
            .filter(|_| self.configured)
            .map(|n| &n.spec)
            .collect();
        let data = serde_json::to_vec_pretty(&specs).map_err(|_| "서버 설정 저장 실패")?;
        let path = dir.join(FILE);
        if saved_servers(&path).is_err() {
            let time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            fs::rename(&path, dir.join(format!("servers-v1.damaged-{time}.json")))
                .map_err(|_| "손상된 서버 설정을 보관하지 못해 저장하지 않았습니다.")?;
        }
        model_state::replace_file(&dir, &path, &data)
    }
    pub fn endpoint(&self) -> &str {
        &self.scope
    }
    pub fn pooled(&self) -> bool {
        self.configured
    }
    pub fn key_configured(&self) -> bool {
        self.nodes
            .iter()
            .any(|n| n.client.as_ref().is_ok_and(Provider::key_configured))
    }
    fn snapshot(&self, force: bool) -> MutexGuard<'_, State> {
        let mut state = self.state.lock().unwrap();
        if force
            || state
                .updated
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            let now = Instant::now();
            let mut previous: Vec<_> = std::mem::take(&mut state.samples)
                .into_iter()
                .map(Some)
                .collect();
            previous.resize_with(self.nodes.len(), || None);
            state.samples = thread::scope(|s| {
                let handles = self
                    .nodes
                    .iter()
                    .zip(previous)
                    .map(|(node, last)| {
                        s.spawn(move || match last {
                            Some(sample)
                                if !force && sample.silent.is_some_and(|s| s.until > now) =>
                            {
                                sample
                            }
                            last => node.inspect(last.as_ref()),
                        })
                    })
                    .collect::<Vec<_>>();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });
            state.updated = Some(Instant::now());
        }
        state
    }
    // Keep slow monitoring requests off the routing lock. Share measurements
    // across tabs, but always read Vibdle's local reservations at response time.
    pub fn live_load(&self) -> Value {
        let mut monitor = self.monitor.lock().unwrap();
        if monitor
            .updated
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            monitor.samples = thread::scope(|scope| {
                let handles: Vec<_> = self
                    .nodes
                    .iter()
                    .map(|node| {
                        scope.spawn(|| {
                            let load = node.load();
                            let online = load.is_some()
                                || node
                                    .client
                                    .as_ref()
                                    .is_ok_and(|c| c.quick_catalog().is_ok());
                            (online, load)
                        })
                    })
                    .collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });
            monitor.updated = Some(Instant::now());
        }
        let rows: Vec<_> = self
            .nodes
            .iter()
            .zip(&monitor.samples)
            .map(|(node, (online, load))| {
                json!({"server":node.spec.name, "online":online, "load":load,
                "cooldown":node.client.as_ref().is_ok_and(Provider::cooling_down),
                "inFlight":node.active.load(Ordering::Relaxed)})
            })
            .collect();
        json!({"servers":rows})
    }

    pub fn status(&self) -> Value {
        let state = self.snapshot(true);
        let rows = self
            .nodes
            .iter()
            .zip(&state.samples)
            .map(|(node, s)| {
                let models = s.catalog.as_ref().ok();
                json!({
                    "server": node.spec,
                    "cooldown":node.client.as_ref().is_ok_and(Provider::cooling_down),
                    "online":models.is_some(),
                    "error":s.catalog.as_ref().err(),
                    "models":models.map(|m|m.keys().collect::<Vec<_>>()),
                    "autoModel":models.and_then(|m|node.auto_model(m)),
                    "load":s.load,
                    "inFlight":node.active.load(Ordering::Relaxed),
                    "latency":s.elapsed_ms,
                    "hasKey":node.client.as_ref().is_ok_and(Provider::key_configured)
                })
            })
            .collect::<Vec<_>>();
        let mut status = json!({"servers":rows,"configured":self.configured});
        if let Some(message) = &self.damaged {
            status["settingsError"] = json!(message);
        }
        status
    }
    pub fn remember_catalog(&self, catalog: Catalog) {
        if !self.configured {
            *self.single_catalog.lock().unwrap() = Some(catalog);
        }
    }
    pub fn model_limits(&self, model: &str) -> Limits {
        if self.configured {
            // route() resolves the actual selected server's limits.
            return Limits::default();
        }
        // Concurrent agents share the first lookup, including a missing
        // /models endpoint. An explicit listing or diagnosis can refresh it.
        let mut cache = self.single_catalog.lock().unwrap();
        let catalog = cache.get_or_insert_with(|| {
            self.nodes[0]
                .client
                .as_ref()
                .unwrap()
                .quick_catalog()
                .unwrap_or_default()
        });
        catalog.get(model).copied().unwrap_or_default()
    }
    pub fn catalog(&self) -> Result<Catalog> {
        if !self.configured {
            // A slow listing must not hold up answers that only need limits.
            let result = self.nodes[0].client.as_ref().unwrap().catalog();
            let mut cache = self.single_catalog.lock().unwrap();
            match &result {
                Ok(catalog) => *cache = Some(catalog.clone()),
                Err(_) => {
                    cache.get_or_insert_with(Catalog::new);
                }
            }
            return result;
        }
        if let Some(message) = &self.damaged {
            return Err(message.clone());
        }
        let state = self.snapshot(false);
        let mut result = Catalog::new();
        for (node, s) in self.nodes.iter().zip(&state.samples) {
            let Some(catalog) = s.models() else { continue };
            for (model, limits) in catalog {
                if !is_auto(model) {
                    add_model(&mut result, model, *limits);
                }
            }
            if let Some(model) = node.auto_model(catalog) {
                add_model(&mut result, AUTO, catalog[model]);
            }
        }
        if result.is_empty() {
            return Err(
                "연결 가능한 폐쇄망 서버가 없습니다. 폐쇄망 LLM 서버 설정을 확인하세요.".into(),
            );
        }
        Ok(result)
    }
    #[cfg(feature = "cloud")]
    pub fn check_key(&self) -> Result<Value> {
        self.nodes[0]
            .client
            .as_ref()
            .map_err(Clone::clone)?
            .check_key()
    }
    pub fn models(&self) -> Result<Vec<String>> {
        Ok(self.catalog()?.into_keys().collect())
    }
    // Pin the synthetic tests to the same deployment as the first request.
    pub fn diagnostic_route(&self, server: &str, model: &str) -> Result<Route<'_>> {
        let node = self
            .nodes
            .iter()
            .find(|node| node.spec.name == server)
            .ok_or("서버가 변경되었습니다.")?;
        if node.client.as_ref().map_err(Clone::clone)?.cooling_down() {
            return Err("서버 배정 일시 중지".into());
        }
        node.active.fetch_add(1, Ordering::Relaxed);
        Ok(Route {
            node,
            model: model.into(),
            limits: Limits::default(),
            info: self
                .configured
                .then(|| json!({"server":server,"model":model})),
        })
    }

    pub fn route(&self, model: &str, limits: Limits) -> Result<Route<'_>> {
        self.route_for(model, limits, false)
    }

    pub fn route_for(&self, model: &str, limits: Limits, image: bool) -> Result<Route<'_>> {
        if !self.configured {
            if image && limits.image == Some(false) {
                return Err(NO_IMAGE.into());
            }
            let node = &self.nodes[0];
            node.active.fetch_add(1, Ordering::Relaxed);
            return Ok(Route {
                node,
                model: model.into(),
                limits,
                info: None,
            });
        }
        if let Some(message) = &self.damaged {
            return Err(message.clone());
        }
        let given = limits;
        let mut state = self.snapshot(false);
        if !is_auto(model)
            && state.samples.iter().any(|s| s.catalog.is_ok())
            && !state
                .samples
                .iter()
                .any(|s| s.models().is_some_and(|c| c.contains_key(model)))
        {
            return Err(
                "연결된 서버에서 이 모델을 찾을 수 없어요. 모델 목록에서 다시 선택하세요.".into(),
            );
        }
        let mut unsupported = false;
        let (i, node, id, limits, load) = self
            .nodes
            .iter()
            .zip(&state.samples)
            .enumerate()
            .filter_map(|(i, (node, s))| {
                let client = node.client.as_ref().ok()?;
                let (id, limits) = match s.models() {
                    Some(models) => {
                        let id = if is_auto(model) {
                            node.auto_model(models)?
                        } else {
                            model
                        };
                        (id, *models.get(id)?)
                    }
                    // Never listed, but only because it was too slow to answer.
                    None => {
                        s.silent?;
                        let id = if is_auto(model) {
                            &node.spec.model
                        } else {
                            model
                        };
                        if id.is_empty() {
                            return None;
                        }
                        (id, given)
                    }
                };
                // A server that just failed is avoided only while another one
                // can take the request.
                let cooldown = client.cooldown();
                let rank = match (&s.catalog, &s.known) {
                    _ if !cooldown.is_zero() => 2,
                    (Ok(_), _) => 0,
                    (_, Some(_)) => 1,
                    _ => 3,
                };
                if image && limits.image == Some(false) {
                    unsupported = true;
                    return None;
                }
                let active = node.active.load(Ordering::Relaxed);
                let pending = active.saturating_sub(s.baseline);
                let load = s.load.unwrap_or_default();
                let busy = active.max(load.running.saturating_add(pending));
                let turn = (i + self.nodes.len() - state.next) % self.nodes.len();
                // Prefer confirmed vision support to unadvertised capabilities.
                // Text-only requests retain the existing load/rotation order.
                let score = (
                    rank,
                    cooldown,
                    image && limits.image.is_none(),
                    load.waiting,
                    busy,
                    s.load.is_none(),
                    turn,
                );
                Some((score, i, node, id.to_string(), limits, s.load))
            })
            .min_by_key(|r| r.0)
            .map(|(_, i, n, m, l, s)| (i, n, m, l, s))
            .ok_or_else(|| match &state.samples[..] {
                _ if unsupported => NO_IMAGE.to_string(),
                [
                    Sample {
                        catalog: Err(reason),
                        ..
                    },
                ] => reason.clone(),
                _ => "사용 가능한 폐쇄망 서버가 없습니다. 서버 연결과 모델 ID를 확인하세요.".into(),
            })?;
        // Reservation and tie-break rotation are one operation across concurrent workers.
        state.next = (i + 1) % self.nodes.len();
        let active = node.active.fetch_add(1, Ordering::Relaxed);
        let info = json!({"server":node.spec.name,"model":id,"load":load,"inFlight":active});
        Ok(Route {
            node,
            model: id,
            limits,
            info: Some(info),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn at_most_sixteen_servers_are_accepted() {
        let specs = |count: usize| {
            let list = (0..count)
                .map(|i| json!({"name":format!("s{i}"),"url":format!("http://127.0.0.1:{}/v1", 9000 + i)}))
                .collect::<Vec<_>>();
            serde_json::from_value(json!(list)).unwrap()
        };
        assert!(Router::configure(specs(16), None).is_ok());
        assert!(Router::configure(specs(17), None).is_err_and(|e| e.contains("16대")));
    }

    #[test]
    fn pooled_http_credentials_cannot_be_saved_or_restored() {
        let old = Router::single(Provider::intranet("http://127.0.0.1/v1", None).unwrap());
        let specs = || {
            serde_json::from_value(json!([
                {"name":"intranet","url":"http://192.168.1.5/v1","key":"test-only"}
            ]))
            .unwrap()
        };
        let result = Router::configure(specs(), Some(&old));
        assert!(result.is_err_and(|e| e.contains("HTTPS") && !e.contains("test-only")));

        // An existing list must remain editable, but the unsafe node must never send requests.
        let restored = Router::configure(specs(), None).unwrap();
        assert!(!restored.key_configured());
        assert!(
            restored
                .diagnostic_route("intranet", "m")
                .is_err_and(|e| e.contains("HTTPS"))
        );
        let status = restored.status();
        assert_eq!(status["servers"][0]["online"], false);
        assert!(!status.to_string().contains("test-only"));
    }
    #[test]
    fn load_from_prometheus() {
        let raw = r#"# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{model_name="other model"} 2.0
vllm:num_requests_running{engine="0"} 1.0
vllm:num_requests_running{engine="1"} 2.0 99999
"#;
        assert_eq!(
            metrics(raw),
            Some(Load {
                waiting: 2,
                running: 3
            })
        );
        assert_eq!(
            metrics("sglang:num_queue_reqs 0\nsglang:num_running_reqs 10"),
            Some(Load {
                waiting: 0,
                running: 10
            })
        );
        assert!(metrics("vllm:num_requests_running 0").is_none());
        assert!(metrics("sglang:num_queue_reqs NaN\nsglang:num_running_reqs 1").is_none());
        assert!(metrics("vllm:num_requests_waiting -1\nvllm:num_requests_running 0").is_none());
    }
    #[test]
    fn concurrent_reservations_and_release_without_metrics() {
        let specs = serde_json::from_value(json!([
            {"name":"A","url":"http://127.0.0.1:1/v1"},
            {"name":"B","url":"http://127.0.0.1:2/v1"}
        ]))
        .unwrap();
        let router = Router::configure(specs, None).unwrap();
        {
            let mut state = router.state.lock().unwrap();
            state.samples = (0..2)
                .map(|_| Sample {
                    catalog: Ok(Catalog::from([("q".to_string(), Limits::default())])),
                    known: None,
                    silent: None,
                    load: None,
                    elapsed_ms: 1,
                    baseline: 0,
                })
                .collect();
            state.updated = Some(Instant::now());
        }
        let first = router.route(AUTO, Limits::default()).unwrap();
        let second = router.route("q", Limits::default()).unwrap();
        assert_ne!(first.provider().endpoint(), second.provider().endpoint());
        drop(second);
        let third = router.route("q", Limits::default()).unwrap();
        assert_ne!(first.provider().endpoint(), third.provider().endpoint());
        drop((first, third));
        assert!(
            router
                .nodes
                .iter()
                .all(|n| n.active.load(Ordering::Relaxed) == 0)
        );
        assert!(router.route("missing", Limits::default()).is_err());
    }
}
