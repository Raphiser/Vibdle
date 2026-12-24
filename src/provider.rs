mod adaptation;
#[cfg(feature = "cloud")]
mod cloud;
use crate::{
    completion, tokens,
    transport::{self, Response},
};
pub(crate) use adaptation::{Auxiliary, ProposalSettings};
#[cfg(feature = "cloud")]
pub use cloud::Cloud;
use reqwest::{Client, ClientBuilder, Request, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{
    io::{BufReader, Read},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, Once},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, String>;

pub struct Provider {
    #[cfg(feature = "cloud")]
    cloud: Option<Cloud>,
    models: Mutex<std::collections::HashMap<String, adaptation::Model>>,
    client: Client,
    base: Url,
    token: Option<String>,
    retry_after: Arc<Mutex<Option<Instant>>>,
    diagnostic_calls: Option<std::sync::atomic::AtomicUsize>,
}

const HEARTBEAT: Duration = Duration::from_secs(2);
// Windows retries a refused port for about two seconds before reporting it.
// A shorter wait would call a stopped server a timeout.
const QUICK_WAIT: Duration = Duration::from_secs(if cfg!(windows) { 5 } else { 2 });

fn client() -> ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(900))
        .user_agent("Vibdle/0.1")
}

pub(crate) fn internal(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => v.is_loopback() || v.is_private(),
        IpAddr::V6(v) => v.is_loopback() || v.is_unique_local(),
    }
}

// Check every address pinned to the client, including fallback addresses.
pub(crate) fn check_transport(url: &Url, addrs: &[SocketAddr], authenticated: bool) -> Result<()> {
    if url.scheme() == "http" && addrs.iter().any(|a| !a.ip().to_canonical().is_loopback()) {
        if authenticated {
            return Err("다른 기기로 인증 키를 보내려면 HTTPS 주소를 사용하세요.".into());
        }
        static WARN: Once = Once::new();
        WARN.call_once(|| {
            eprintln!(
                "주의 · 다른 기기에 HTTP로 보내는 내용은 암호화되지 않습니다. HTTPS를 권장합니다."
            );
        });
    }
    Ok(())
}

pub(crate) fn local_key() -> Option<String> {
    crate::app_env::var("LOCAL_API_KEY")
        .ok()
        .filter(|k| !k.is_empty())
}

impl Provider {
    pub fn local() -> Result<Self> {
        let base = crate::app_env::var("LOCAL_BASE_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:8000/v1".into());
        Self::intranet(&base, local_key()).map_err(|e| format!("VIBDLE_LOCAL_BASE_URL · {e}"))
    }

    pub fn intranet(address: &str, token: Option<String>) -> Result<Self> {
        Self::intranet_with(address, token, Arc::new(transport::system_lookup))
    }

    fn intranet_with(
        address: &str,
        token: Option<String>,
        lookup: Arc<transport::Lookup>,
    ) -> Result<Self> {
        let base =
            Url::parse(&format!("{}/", address.trim_end_matches('/'))).map_err(|_| NO_SCHEME)?;
        if !matches!(base.scheme(), "http" | "https") {
            return Err(NO_SCHEME.into());
        }
        if !base.username().is_empty() || base.password().is_some() {
            return Err("서버 주소에서 사용자 이름과 비밀번호를 빼 주세요. 인증이 필요하면 API 키로 설정하세요.".into());
        }
        if base.query().is_some() || base.fragment().is_some() {
            return Err(
                "서버 주소에서 ?나 # 뒤의 내용을 빼 주세요. 예: http://10.0.0.5:8000/v1".into(),
            );
        }
        if !base.path().ends_with("/v1/") {
            return Err(NO_V1.into());
        }
        let host = base.host_str().ok_or("호스트가 없습니다.")?;
        base.port_or_known_default().ok_or("잘못된 포트입니다.")?;
        // A name that cannot be found yet, such as before a VPN connects, is
        // checked when it is used. An address that was found must be internal.
        match lookup(host.trim_matches(['[', ']'])) {
            Ok(found) => transport::check_addresses(&base, &found, token.is_some())?,
            Err(_) if base.domain().is_some() => {}
            Err(_) => return Err(NO_NAME.into()),
        }
        let builder = client().dns_resolver(Arc::new(transport::Intranet {
            url: base.clone(),
            authenticated: token.is_some(),
            lookup,
        }));
        Self::new(builder, base, token)
    }

    pub fn server_name(&self) -> &'static str {
        #[cfg(feature = "cloud")]
        if let Some(service) = self.cloud {
            return service.name();
        }
        "기본 서버"
    }

    fn new(builder: ClientBuilder, base: Url, token: Option<String>) -> Result<Self> {
        let client = builder.build().map_err(|_| "HTTP 클라이언트 초기화 실패")?;
        Ok(Self {
            #[cfg(feature = "cloud")]
            cloud: None,
            models: Default::default(),
            client,
            base,
            token,
            diagnostic_calls: None,
            retry_after: Default::default(),
        })
    }

    pub fn endpoint(&self) -> &str {
        self.base.as_str()
    }

    pub fn diagnostic_session(&self) -> Self {
        Self {
            #[cfg(feature = "cloud")]
            cloud: self.cloud,
            models: Default::default(),
            client: self.client.clone(),
            base: self.base.clone(),
            token: self.token.clone(),
            diagnostic_calls: Some(Default::default()),
            retry_after: self.retry_after.clone(),
        }
    }
    pub fn attempts(&self) -> usize {
        self.diagnostic_calls
            .as_ref()
            .map_or(0, |n| n.load(std::sync::atomic::Ordering::Relaxed))
    }

    fn request(&self, body: Option<&Value>) -> Result<Request> {
        #[cfg(feature = "cloud")]
        if let Some(service) = self.cloud {
            return service
                .request(self, body)?
                .build()
                .map_err(|_| "요청 생성 실패. 인증 키 형식을 확인하세요.".into());
        }
        let mut builder = match body {
            Some(payload) => self
                .client
                .post(self.base.join("chat/completions").unwrap())
                .json(payload),
            None => self.client.get(self.base.join("models").unwrap()),
        };
        if let Some(token) = &self.token {
            builder = builder.bearer_auth(token);
        }
        builder
            .build()
            .map_err(|_| "요청 생성 실패. 인증 키 형식을 확인하세요.".into())
    }

    pub fn cooling_down(&self) -> bool {
        !self.cooldown().is_zero()
    }
    pub fn cooldown(&self) -> Duration {
        self.retry_after
            .lock()
            .unwrap()
            .map_or(Duration::ZERO, |t| {
                t.saturating_duration_since(Instant::now())
            })
    }
    fn pause(&self) {
        *self.retry_after.lock().unwrap() = Some(Instant::now() + Duration::from_secs(10));
    }
    fn send<'a>(
        &self,
        body: Option<&Value>,
        current: &'a dyn Fn() -> Result<()>,
    ) -> Result<Response<'a>> {
        let response = self.transmit(body, None, current, &mut || current())?;
        if !response.status().is_success() {
            return Err(status_error(response.status().as_u16()));
        }
        Ok(response)
    }

    fn transmit<'a>(
        &self,
        body: Option<&Value>,
        optional: Option<Duration>,
        current: &'a dyn Fn() -> Result<()>,
        waiting: &mut dyn FnMut() -> Result<()>,
    ) -> Result<Response<'a>> {
        let mut request = self.request(body)?;
        if let Some(timeout) = optional {
            *request.timeout_mut() = Some(timeout);
        } else if body.is_none() {
            *request.timeout_mut() = Some(Duration::from_secs(25));
        } else if let Some(calls) = &self.diagnostic_calls {
            if calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) >= 5 {
                return Err("진단 요청 횟수 초과".into());
            }
            *request.timeout_mut() = Some(Duration::from_secs(90));
        }
        // A request may have been stopped, or its connection replaced, while
        // waiting for an earlier attempt's parameter rejection.
        current()?;
        let response =
            transport::execute(&self.client, request, current, waiting)?.map_err(|e| {
                if body.is_some() && optional.is_none() {
                    self.pause();
                }
                transport_error(&e)
            })?;
        let status = response.status();
        if body.is_some()
            && optional.is_none()
            && (status.is_server_error() || status.as_u16() == 429)
        {
            self.pause();
        }
        if !(status.is_success() || body.is_some() && matches!(status.as_u16(), 400 | 422)) {
            return Err(status_error(status.as_u16()));
        }
        Ok(response)
    }

    fn data(response: Response<'_>) -> Result<Value> {
        let mut bytes = Vec::new();
        const LIMIT: u64 = completion::BYTE_LIMIT;
        response
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::TimedOut {
                    "모델 서버 응답 시간 초과"
                } else {
                    "응답 수신 실패"
                }
            })?;
        if bytes.len() as u64 > LIMIT {
            return Err("응답 크기 제한 초과".into());
        }
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| "서버 JSON 응답 오류")?;
        if !data["error"].is_null() {
            return Err("모델이 요청 처리에 실패했습니다.".into());
        }
        Ok(data)
    }

    fn parse_catalog(&self, data: Value) -> Result<tokens::Catalog> {
        #[cfg(feature = "cloud")]
        if let Some(service) = self.cloud {
            return service.catalog(data);
        }
        tokens::catalog(&data)
    }

    pub fn catalog(&self) -> Result<tokens::Catalog> {
        self.parse_catalog(Self::data(self.send(None, &|| Ok(()))?)?)
    }

    pub fn quick_catalog(&self) -> Result<tokens::Catalog> {
        let mut req = self.request(None)?;
        *req.timeout_mut() = Some(QUICK_WAIT);
        let response = transport::execute(&self.client, req, &|| Ok(()), &mut || Ok(()))?
            .map_err(|e| transport_error(&e))?;
        if !response.status().is_success() {
            return Err(status_error(response.status().as_u16()));
        }
        self.parse_catalog(Self::data(response)?)
    }
    #[cfg(feature = "cloud")]
    pub fn check_key(&self) -> Result<Value> {
        let service = self.cloud.ok_or("API 연결이 아닙니다.")?;
        let mut req = service
            .key_request(self)?
            .build()
            .map_err(|_| "요청 생성 실패. 인증 키 형식을 확인하세요.")?;
        *req.timeout_mut() = Some(Duration::from_secs(15));
        let response = transport::execute(&self.client, req, &|| Ok(()), &mut || Ok(()))?
            .map_err(|e| transport_error(&e))?;
        if !response.status().is_success() {
            return Err(status_error(response.status().as_u16()));
        }
        let data = Self::data(response)?;
        // Keep the account's label, usage and amounts out of the browser.
        let spent = data["data"]["limit_remaining"]
            .as_f64()
            .is_some_and(|left| left <= 0.0);
        Ok(json!({"valid":true,"limitReached":spent}))
    }
    pub fn metrics(&self) -> Option<String> {
        let mut req = self.request(None).ok()?;
        *req.url_mut() = self.base.join("../metrics").ok()?;
        *req.timeout_mut() = Some(Duration::from_millis(900));
        let response = transport::execute(&self.client, req, &|| Ok(()), &mut || Ok(()))
            .ok()?
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let mut data = String::new();
        const LIMIT: u64 = 4 * 1024 * 1024;
        response.take(LIMIT + 1).read_to_string(&mut data).ok()?;
        (data.len() as u64 <= LIMIT).then_some(data)
    }
    pub fn session_token(&self) -> Option<String> {
        self.token.clone()
    }

    pub fn generate(
        &self,
        body: Value,
        current: &dyn Fn() -> Result<()>,
        emit: impl FnMut(Value) -> Result<()>,
    ) -> Result<Value> {
        self.complete(body, None, current, emit)
    }

    fn complete(
        &self,
        mut body: Value,
        deadline: Option<Instant>,
        current: &dyn Fn() -> Result<()>,
        mut emit: impl FnMut(Value) -> Result<()>,
    ) -> Result<Value> {
        let mut changes = 0;
        // Show that a slow or queued model is still being waited for. Writing it
        // also notices a browser that has gone away.
        let started = Instant::now();
        let mut shown = Duration::ZERO;
        let mut waiting = || {
            current()?;
            if started.elapsed() >= shown + HEARTBEAT {
                shown = started.elapsed();
                emit(json!({"waitingMs":shown.as_millis() as u64}))?;
            }
            Ok(())
        };
        let mut response = loop {
            self.adapt(&mut body);
            let timeout = deadline
                .map(|end| {
                    end.checked_duration_since(Instant::now())
                        .ok_or("모델 서버 응답 시간 초과")
                })
                .transpose()?;
            let response = self.transmit(Some(&body), timeout, current, &mut waiting)?;
            let code = response.status().as_u16();
            if !matches!(code, 400 | 422) {
                break response;
            }
            // Do not update later requests' compatibility preferences from
            // an attempt that was already cancelled while waiting for headers.
            current()?;
            let reason = adaptation::rejection(response);
            let retry = changes < 2
                && self.diagnostic_calls.is_none()
                && (self.rejected_parameter(&body, &reason)
                    || adaptation::fit_context(&mut body, &reason));
            if !retry {
                return Err(if adaptation::exceeds_context(&reason) {
                    crate::failure::CONTEXT.into()
                } else if adaptation::exceeds_output(&reason) {
                    format!(
                        "HTTP {code} · 답변 길이 한도가 이 모델의 최대치보다 큽니다. 설정에서 답변 길이를 줄여 주세요."
                    )
                } else {
                    status_error(code)
                });
            }
            changes += 1;
        };
        let limit = body["max_tokens"]
            .as_u64()
            .or_else(|| body["max_completion_tokens"].as_u64())
            .ok_or("출력 한도 누락")? as u32;
        let model = body["model"].as_str().unwrap_or_default();
        let mut untagged = self.untagged_reasoning(model);
        let expected = untagged;
        let first = response.prepare(&mut waiting);
        let result = if first.is_ok()
            && response
                .headers()
                .get("content-type")
                .and_then(|header| header.to_str().ok())
                .is_some_and(|value| value.starts_with("text/event-stream"))
        {
            completion::events(BufReader::new(response), limit, &mut untagged, emit)
        } else {
            first
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::TimedOut => "모델 서버 응답 시간 초과".to_owned(),
                    std::io::ErrorKind::ConnectionAborted => completion::LOST.to_owned(),
                    // The reason the wait was stopped.
                    _ => e.to_string(),
                })
                .and_then(|_| Self::data(response))
                .and_then(|data| completion::json_reply(&data, limit, &mut untagged))
        };
        if result.is_ok() && untagged != expected {
            self.remember_untagged_reasoning(model, untagged);
        }
        if result.is_err() {
            // Report why the connection was dropped, not that it was.
            current()?;
        }
        result
    }

    // Some compatible servers deliver SSE even when stream=false. Consume
    // either encoding privately, without weakening the answer's error policy.
    pub(crate) fn suggestions(
        &self,
        body: Value,
        deadline: Instant,
        current: &dyn Fn() -> Result<()>,
    ) -> Result<Value> {
        self.complete(body, Some(deadline), current, |_| Ok(()))
    }

    pub fn key_configured(&self) -> bool {
        self.token.as_ref().is_some_and(|token| !token.is_empty())
    }

    pub fn probe_message(&self, body: Value) -> Result<Value> {
        self.checked_probe(body, &|| Ok(()))
    }

    pub fn checked_probe(&self, body: Value, current: &dyn Fn() -> Result<()>) -> Result<Value> {
        let data = Self::data(self.send(Some(&body), current)?)?;
        let choice = &data["choices"][0];
        match choice["finish_reason"].as_str() {
            Some("stop" | "tool_calls") if choice["error"].is_null() => {
                Ok(choice["message"].clone())
            }
            Some("length") => {
                Err("진단 응답이 토큰 한도에 도달해 도구 실행을 중단했습니다.".into())
            }
            _ => Err("모델이 정상적으로 응답을 마치지 못했습니다.".into()),
        }
    }
}

// Tell a stopped server, a misspelled name and a certificate problem apart.
// Only the error's type is inspected, never the address or a response body.
fn transport_error(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() && !error.is_connect() {
        return "모델 서버 응답 시간 초과";
    }
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>()
            && io.kind() == std::io::ErrorKind::ConnectionRefused
        {
            return "서버 연결 실패. 모델 서버가 꺼져 있거나 포트가 다릅니다. 서버 실행 상태와 주소를 확인하세요.";
        }
        if cause.is::<transport::Refused>() {
            return "로컬 모드에서는 루프백과 사설 IP만 허용됩니다. 서버 이름이 가리키는 주소를 확인하세요.";
        }
        if cause.to_string().starts_with("dns error")
            && cause.source().is_none_or(|e| !e.is::<transport::Refused>())
        {
            return NO_NAME;
        }
        source = cause.source();
    }
    if error.is_timeout() {
        "서버 연결 실패. 정해진 시간 안에 연결되지 않았습니다. 주소, 방화벽과 네트워크를 확인하세요."
    } else if error.is_connect() && error.url().is_some_and(|url| url.scheme() == "https") {
        "서버 연결 실패. TLS 인증서를 확인하지 못했습니다. 인증서와 https 지원 여부를 확인하세요."
    } else {
        "서버 연결 실패. 주소, TLS 인증서와 네트워크를 확인하세요."
    }
}
const NO_SCHEME: &str =
    "서버 주소는 http:// 또는 https://로 시작해야 합니다. 예: http://10.0.0.5:8000/v1";
const NO_V1: &str = "주소 끝에 /v1을 붙여 주세요. 예: http://10.0.0.5:8000/v1";
const NO_NAME: &str =
    "서버 연결 실패. 서버 이름을 찾지 못했습니다. 주소의 철자와 네트워크를 확인하세요.";

// Never include raw upstream error bodies, headers or credentials in diagnostics.
fn status_error(code: u16) -> String {
    let help = match code {
        300..=399 => "리디렉션 차단. 최종 서버 주소를 확인하세요.",
        401 | 403 => "API 키와 접근 권한을 확인하세요.",
        402 => "계정 크레딧 또는 사용 한도를 확인하세요.",
        413 => crate::failure::CONTEXT,
        400 | 404 | 422 => "모델 ID, 주소와 도구 지원 여부를 확인하세요.",
        429 => "요청 한도 초과. 잠시 후 다시 시도하세요.",
        _ => "서버 요청 실패",
    };
    format!("HTTP {code} · {help}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn internal_only() {
        for invalid in [
            "https://8.8.8.8/v1",
            "http://[::ffff:808:808]/v1",
            "http://169.254.169.254/v1",
            "http://secret@localhost/v1",
            "http://localhost/v1?q",
            "http://[2001:db8::1]/v1",
            "file:///v1",
        ] {
            assert!(Provider::intranet(invalid, None).is_err(), "{invalid}");
        }
        for valid in [
            "https://10.10.1.2/v1",
            "http://[::1]:8000/v1/",
            "http://localhost:8000/v1",
        ] {
            assert!(Provider::intranet(valid, None).is_ok(), "{valid}");
        }
    }
    #[test]
    fn names_are_looked_up_again_and_still_checked() {
        use std::{io::Write, net::TcpListener, sync::atomic::AtomicUsize};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let turn = Arc::new(AtomicUsize::new(0));
        let step = turn.clone();
        // The name is unknown at first, then moves between addresses.
        let lookup = move |name: &str| {
            assert_eq!(name, "model.internal.test");
            match step.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                0 | 1 => Err(std::io::ErrorKind::NotFound.into()),
                2 => Ok(vec!["127.0.0.1:0".parse().unwrap()]),
                3 => Ok(vec!["8.8.8.8:0".parse().unwrap()]),
                _ => Ok(vec![
                    "10.0.0.1:0".parse().unwrap(),
                    "8.8.8.8:0".parse().unwrap(),
                ]),
            }
        };
        let address = format!("http://model.internal.test:{port}/v1");
        let provider = Provider::intranet_with(&address, None, Arc::new(lookup)).unwrap();
        assert_eq!(provider.quick_catalog().unwrap_err(), NO_NAME);
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 2048]).unwrap();
            let body = r#"{"data":[{"id":"demo"}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        assert!(provider.quick_catalog().unwrap().contains_key("demo"));
        server.join().unwrap();
        for _ in 0..2 {
            let error = provider.quick_catalog().unwrap_err();
            assert!(error.contains("사설 IP만"), "{error}");
        }
        assert_eq!(turn.load(std::sync::atomic::Ordering::SeqCst), 5);
        // A key is never sent over HTTP to another machine that a name points to.
        let address = "http://model.internal.test/v1";
        let remote = |_: &str| Ok(vec!["10.0.0.1:0".parse().unwrap()]);
        assert!(
            Provider::intranet_with(address, Some("test-only".into()), Arc::new(remote)).is_err()
        );
    }
    #[test]
    fn connection_failures_have_different_causes() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let provider = Provider::intranet(&format!("http://127.0.0.1:{port}/v1"), None).unwrap();
        let error = provider.quick_catalog().unwrap_err();
        assert_eq!(crate::failure::kind(&error), "refused", "{error}");
        assert!(!error.contains(&port.to_string()));
        // A plain HTTP server behind an https address.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            use std::io::Write;
            while let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.read(&mut [0; 512]);
                let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
            }
        });
        let provider = Provider::intranet(&format!("https://127.0.0.1:{port}/v1"), None).unwrap();
        let error = provider.quick_catalog().unwrap_err();
        assert_eq!(crate::failure::kind(&error), "tls", "{error}");
        assert_eq!(crate::failure::kind(NO_NAME), "dns");
    }
    #[test]
    fn local_request() {
        let p = Provider::intranet("http://127.0.0.1:30000/v1", None).unwrap();
        assert_eq!(p.request(None).unwrap().url().path(), "/v1/models");
        let req = p.request(Some(&json!({}))).unwrap();
        assert_eq!(
            req.url().as_str(),
            "http://127.0.0.1:30000/v1/chat/completions"
        );
        assert!(!req.headers().contains_key("authorization"));
    }
    #[test]
    fn local_credentials_require_https_outside_loopback() {
        let mixed = [
            "127.0.0.1:8000".parse().unwrap(),
            "192.168.1.2:8000".parse().unwrap(),
        ];
        let url = Url::parse("http://localhost:8000/v1").unwrap();
        assert!(check_transport(&url, &mixed, true).is_err());
        for url in [
            "http://10.10.1.2/v1",
            "http://[fc00::a]/v1",
            "http://[::ffff:192.168.1.2]/v1",
        ] {
            let err = Provider::intranet(url, Some("test-only".into()))
                .err()
                .expect("a private network is not a secure transport");
            assert!(err.contains("HTTPS") && !err.contains("test-only"));
            let plain = Provider::intranet(url, None).unwrap();
            assert!(
                !plain
                    .request(None)
                    .unwrap()
                    .headers()
                    .contains_key("authorization")
            );
        }
        for url in [
            "http://127.0.0.1:8000/v1",
            "http://localhost:8000/v1",
            "http://[::1]/v1",
            "http://[::ffff:127.0.0.1]/v1",
            "https://10.10.1.2/v1",
        ] {
            let p = Provider::intranet(url, Some("test-only".into())).unwrap();
            for payload in [None, Some(&json!({}))] {
                assert_eq!(
                    p.request(payload).unwrap().headers()["authorization"],
                    "Bearer test-only"
                );
            }
        }
    }
    #[cfg(feature = "cloud")]
    #[test]
    fn fixed_openrouter_route() {
        let p = Cloud::OpenRouter.connect(Some("demo".into())).unwrap();
        let req = p.request(Some(&json!({"model":"demo/qwen"}))).unwrap();
        assert_eq!(
            req.url().as_str(),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(req.headers()["authorization"], "Bearer demo");
        assert_eq!(req.method(), "POST");
        assert_eq!(
            p.request(None).unwrap().url().as_str(),
            "https://openrouter.ai/api/v1/models"
        );
    }
}
