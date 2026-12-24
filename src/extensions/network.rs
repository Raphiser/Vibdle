use crate::{
    Result,
    transport::{self, Check, Response},
};
use reqwest::{
    Client, Method, RequestBuilder, Url,
    header::{HeaderMap, HeaderValue},
    redirect::Policy,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::Read,
    net::{SocketAddr, ToSocketAddrs},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const LOOKUP: Duration = Duration::from_secs(5);

// The system resolver cannot be interrupted, so wait for it on another thread.
fn lookup(host: &str, port: u16, check: &Check<'_>) -> Result<Vec<SocketAddr>> {
    let (sender, found) = mpsc::channel();
    let name = host.to_owned();
    thread::Builder::new()
        .spawn(move || {
            let addresses = (name.as_str(), port).to_socket_addrs();
            let _ = sender.send(addresses.map(Iterator::collect::<Vec<_>>));
        })
        .map_err(|_| "서버 주소 확인 실패")?;
    let deadline = Instant::now() + LOOKUP;
    loop {
        match found.recv_timeout(Duration::from_millis(100)) {
            Ok(result) => return result.map_err(|_| "서버 주소 확인 실패".into()),
            Err(_) if Instant::now() >= deadline => {
                return Err("서버 주소 확인 시간 초과".into());
            }
            Err(_) => check()?,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Endpoint {
    pub url: String,
    #[serde(default)]
    pub key_env: String,
    #[serde(default)]
    pub api_key: bool,
}

pub struct Connection {
    pub url: Url,
    client: Client,
}

impl Endpoint {
    pub fn connect(&self, profile: &str, check: &Check<'_>) -> Result<Connection> {
        let url = Url::parse(&self.url).map_err(|_| "HTTP 주소를 확인하세요.")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("인증 정보, 쿼리, 프래그먼트가 없는 HTTP(S) 주소가 필요합니다.".into());
        }
        let host = url.host_str().ok_or("호스트 누락")?;
        let port = url
            .port_or_known_default()
            .filter(|p| *p != 0)
            .ok_or("포트 오류")?;
        let addrs = lookup(host.trim_matches(['[', ']']), port, check)?;
        if addrs.is_empty()
            || !addrs.iter().all(|a| {
                let ip = a.ip().to_canonical();
                if profile == "local" {
                    crate::provider::internal(ip)
                } else {
                    ip.is_loopback()
                        || (url.scheme() == "https"
                            && !crate::provider::internal(ip)
                            && !ip.is_unspecified()
                            && !matches!(ip,std::net::IpAddr::V4(v) if v.is_link_local())
                            && !matches!(ip,std::net::IpAddr::V6(v) if v.is_unicast_link_local()))
                }
            })
        {
            return Err(
                "폐쇄망은 사설 IP와 루프백, Vibdle API는 외부 HTTPS와 루프백만 허용됩니다.".into(),
            );
        }
        crate::provider::check_transport(&url, &addrs, !self.key_env.is_empty())?;
        let mut headers = HeaderMap::new();
        if !self.key_env.is_empty() {
            let suffix = self
                .key_env
                .strip_prefix("VIBDLE_")
                .or_else(|| self.key_env.strip_prefix("RIZZ_"))
                .filter(|name| name.starts_with("TOOL_"));
            if !self
                .key_env
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            {
                return Err(
                    "인증 환경 변수 이름은 VIBDLE_TOOL_로 시작하는 대문자, 숫자, 밑줄만 사용하세요."
                        .into(),
                );
            }
            let suffix = suffix.ok_or("인증 환경 변수 이름은 VIBDLE_TOOL_로 시작해야 합니다.")?;
            let key = crate::app_env::var(suffix)
                .ok()
                .filter(|s| !s.trim().is_empty())
                .ok_or("도구 인증 환경 변수가 설정되지 않았습니다.")?;
            let (name, value) = if self.api_key {
                ("x-api-key", key)
            } else {
                ("authorization", format!("Bearer {key}"))
            };
            let mut secret = HeaderValue::from_str(&value).map_err(|_| "잘못된 인증 값")?;
            secret.set_sensitive(true);
            headers.insert(name, secret);
        }
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(20))
            .default_headers(headers);
        if url.domain().is_some() {
            builder = builder.resolve_to_addrs(host, &addrs);
        }
        let client = builder.build().map_err(|_| "HTTP 초기화 실패")?;
        Ok(Connection { url, client })
    }
}

impl Connection {
    pub fn request(&self, method: Method) -> RequestBuilder {
        self.client.request(method, self.url.clone())
    }
    pub fn rest(&self, method: &str, args: &Value, check: &Check<'_>) -> Result<Value> {
        let method = Method::from_bytes(method.as_bytes()).map_err(|_| "HTTP 메서드 오류")?;
        let req = self.request(method.clone());
        let req = if method == Method::GET {
            req.query(args)
        } else {
            req.json(args)
        };
        let response = self.send(req, check)?;
        let status = response.status().as_u16();
        let raw = body(response, 32768)?;
        if raw.trim().is_empty() {
            return Ok(serde_json::json!({"status":status}));
        }
        Ok(serde_json::from_str(&raw).unwrap_or(Value::String(raw)))
    }
    pub fn send<'a>(&self, req: RequestBuilder, check: &'a Check<'_>) -> Result<Response<'a>> {
        let response = self.probe(req, check)?;
        if !response.status().is_success() {
            return Err(format!("HTTP 응답 오류 ({})", response.status().as_u16()));
        }
        Ok(response)
    }
    pub fn probe<'a>(&self, req: RequestBuilder, check: &'a Check<'_>) -> Result<Response<'a>> {
        let req = req.build().map_err(|_| "HTTP 요청 생성 실패")?;
        transport::execute(&self.client, req, check, &mut || check())?
            .map_err(|_| "HTTP 연결 실패 또는 시간 초과 · 자동 재시도 안 함".into())
    }
}
pub fn body(response: Response<'_>, limit: u64) -> Result<String> {
    let mut raw = Vec::new();
    response
        .take(limit + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "HTTP 연결 실패 · 응답을 끝까지 받지 못했습니다.")?;
    if raw.len() as u64 > limit {
        return Err(format!(
            "HTTP 응답은 {} KiB 이하만 지원합니다.",
            limit / 1024
        ));
    }
    String::from_utf8(raw).map_err(|_| "UTF-8 응답을 읽을 수 없습니다.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::Write,
        net::TcpListener,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        thread,
    };

    fn endpoint(url: &str) -> Endpoint {
        Endpoint {
            url: url.into(),
            key_env: String::new(),
            api_key: false,
        }
    }

    #[test]
    fn each_edition_reaches_only_its_own_side_of_the_network() {
        for (url, local, api) in [
            ("http://127.0.0.1:9/x", true, true),
            ("https://127.0.0.1:9/x", true, true),
            ("http://10.0.0.1/x", true, false),
            ("https://192.168.0.1/x", true, false),
            ("https://[fc00::1]/x", true, false),
            ("https://8.8.8.8/x", false, true),
            ("http://8.8.8.8/x", false, false),
            ("https://169.254.169.254/x", false, false),
            ("https://[fe80::1]/x", false, false),
            ("https://0.0.0.0/x", false, false),
            ("https://[::ffff:10.0.0.1]/x", true, false),
            ("https://user:pw@127.0.0.1/x", false, false),
            ("https://127.0.0.1/x?key=1", false, false),
            ("file:///etc/hosts", false, false),
        ] {
            assert_eq!(
                endpoint(url).connect("local", &|| Ok(())).is_ok(),
                local,
                "local {url}"
            );
            assert_eq!(
                endpoint(url).connect("openrouter", &|| Ok(())).is_ok(),
                api,
                "api {url}"
            );
        }
        // A tool may read only its own keys. PATH is always set, so a missing
        // value cannot be what refuses these names.
        for name in [
            "OPENAI_API_KEY",
            "PATH",
            "VIBDLE_LOCAL_API_KEY",
            "TOOL_DEMO",
        ] {
            let mut other = endpoint("http://127.0.0.1:9/x");
            other.key_env = name.into();
            let error = other.connect("local", &|| Ok(())).err().unwrap();
            assert!(error.contains("VIBDLE_TOOL_"), "{name}: {error}");
        }
    }

    #[test]
    fn tools_never_redirect_retry_or_read_without_a_limit() {
        for (reply, expected) in [
            (
                "HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\n\r\n".to_owned(),
                "(302)",
            ),
            (
                "HTTP/1.1 503 Busy\r\nContent-Length: 0\r\n\r\n".into(),
                "(503)",
            ),
            (String::new(), "자동 재시도 안 함"),
            (
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: 32769\r\n\r\n{}",
                    "x".repeat(32769)
                ),
                "32 KiB",
            ),
            // The limit falls inside a character.
            (
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: 33000\r\n\r\n{}",
                    "가".repeat(11000)
                ),
                "32 KiB",
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{".into(),
                "HTTP 연결 실패",
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/x", listener.local_addr().unwrap());
            let count = Arc::new(AtomicUsize::new(0));
            let seen = count.clone();
            thread::spawn(move || {
                while let Ok((mut stream, _)) = listener.accept() {
                    seen.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.read(&mut [0; 4096]);
                    let _ = stream.write_all(reply.as_bytes());
                }
            });
            let connection = endpoint(&url).connect("local", &|| Ok(())).unwrap();
            let error = connection
                .rest("POST", &json!({"a":1}), &|| Ok(()))
                .unwrap_err();
            assert!(error.contains(expected), "{error}");
            thread::sleep(Duration::from_millis(100));
            assert_eq!(count.load(Ordering::SeqCst), 1, "{expected}");
        }
    }

    #[test]
    fn a_stopped_tool_request_does_not_wait_for_the_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", listener.local_addr().unwrap());
        let connection = endpoint(&url).connect("local", &|| Ok(())).unwrap();
        let started = std::time::Instant::now();
        let check = || {
            if started.elapsed() > Duration::from_millis(200) {
                Err("중단".to_owned())
            } else {
                Ok(())
            }
        };
        assert_eq!(
            connection.rest("GET", &json!({}), &check).unwrap_err(),
            "중단"
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
