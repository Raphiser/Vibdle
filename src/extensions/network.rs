use crate::Result;
use reqwest::{
    Method, Url,
    blocking::{Client, RequestBuilder, Response},
    header::{HeaderMap, HeaderValue},
    redirect::Policy,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{io::Read, net::ToSocketAddrs, time::Duration};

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
    pub fn connect(&self, profile: &str) -> Result<Connection> {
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
        let addrs: Vec<_> = (host.trim_matches(['[', ']']), port)
            .to_socket_addrs()
            .map_err(|_| "서버 주소 확인 실패")?
            .collect();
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
    pub fn rest(&self, method: &str, args: &Value) -> Result<Value> {
        let method = Method::from_bytes(method.as_bytes()).map_err(|_| "HTTP 메서드 오류")?;
        let req = self.request(method.clone());
        let req = if method == Method::GET {
            req.query(args)
        } else {
            req.json(args)
        };
        let response = send(req)?;
        let status = response.status().as_u16();
        let raw = body(response, 32768)?;
        if raw.trim().is_empty() {
            return Ok(serde_json::json!({"status":status}));
        }
        Ok(serde_json::from_str(&raw).unwrap_or(Value::String(raw)))
    }
}
pub fn send(req: RequestBuilder) -> Result<Response> {
    let response = req
        .send()
        .map_err(|_| "HTTP 연결 실패 또는 시간 초과 · 자동 재시도 안 함")?;
    if !response.status().is_success() {
        return Err(format!("HTTP 응답 오류 ({})", response.status().as_u16()));
    }
    Ok(response)
}
pub fn body(response: Response, limit: u64) -> Result<String> {
    let mut raw = String::new();
    response
        .take(limit + 1)
        .read_to_string(&mut raw)
        .map_err(|_| "UTF-8 응답을 읽을 수 없습니다.")?;
    if raw.len() as u64 > limit {
        return Err(format!(
            "HTTP 응답은 {} KiB 이하만 지원합니다.",
            limit / 1024
        ));
    }
    Ok(raw)
}
