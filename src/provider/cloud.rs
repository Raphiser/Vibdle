//! Fixed first-party routes. An API key never selects or overrides a URL.
use super::{Provider, Result, client};
use reqwest::{RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Cloud {
    #[default]
    OpenRouter,
    OpenAI,
    Anthropic,
}

impl Cloud {
    pub const ALL: [Self; 3] = [Self::OpenRouter, Self::OpenAI, Self::Anthropic];

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|v| v.name().eq_ignore_ascii_case(name))
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::OpenRouter => "OpenRouter",
            Self::OpenAI => "OpenAI",
            Self::Anthropic => "Anthropic",
        }
    }

    pub fn env(self) -> &'static str {
        match self {
            Self::OpenRouter => "OPENROUTER_API_KEY",
            Self::OpenAI => "OPENAI_API_KEY",
            Self::Anthropic => "ANTHROPIC_API_KEY",
        }
    }

    pub fn base(self) -> &'static str {
        match self {
            Self::OpenRouter => "https://openrouter.ai/api/v1/",
            Self::OpenAI => "https://api.openai.com/v1/",
            Self::Anthropic => "https://api.anthropic.com/v1/",
        }
    }

    pub fn environment_key(self) -> Option<String> {
        std::env::var(self.env())
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| Self::valid_key(v))
    }

    pub fn valid_key(key: &str) -> bool {
        !key.is_empty() && key.len() <= 1024 && key.bytes().all(|b| b.is_ascii_graphic())
    }

    pub fn connect(self, token: Option<String>) -> Result<Provider> {
        let mut provider = Provider::new(
            client().https_only(true),
            Url::parse(self.base()).unwrap(),
            token,
        )?;
        provider.cloud = Some(self);
        Ok(provider)
    }

    // Use the providers' Chat Completions interfaces for all turns, including
    // streaming, auxiliary calls and diagnostic probes. Preserve tool metadata.
    pub(super) fn request(
        self,
        provider: &Provider,
        body: Option<&Value>,
    ) -> Result<RequestBuilder> {
        let token = provider.token.as_deref();
        if body.is_none() && self == Self::OpenRouter {
            return Ok(provider.client.get(provider.base.join("models").unwrap()));
        }
        let key = token.ok_or_else(|| format!("{} API 키를 등록하세요.", self.name()))?;
        if let Some(body) = body {
            let request = provider
                .client
                .post(provider.base.join("chat/completions").unwrap())
                .bearer_auth(key);
            if self == Self::OpenRouter {
                return Ok(request.json(body));
            }
            let mut payload = body.clone();
            if let Some(fields) = payload.as_object_mut() {
                fields.remove("reasoning");
                fields.remove("chat_template_kwargs");
                if self == Self::OpenAI
                    && let Some(cap) = fields.remove("max_tokens")
                {
                    fields.entry("max_completion_tokens").or_insert(cap);
                }
            }
            return Ok(request.json(&payload));
        }
        let request = provider.client.get(provider.base.join("models").unwrap());
        if self == Self::Anthropic {
            Ok(request
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
                .query(&[("limit", 1000)]))
        } else {
            Ok(request.bearer_auth(key))
        }
    }

    // Free metadata lookups that fail for a wrong key. OpenRouter lists its
    // models publicly, so only its key endpoint proves that a key works.
    pub(super) fn key_request(self, provider: &Provider) -> Result<RequestBuilder> {
        if self != Self::OpenRouter {
            return self.request(provider, None);
        }
        let key = provider
            .token
            .as_deref()
            .ok_or_else(|| format!("{} API 키를 등록하세요.", self.name()))?;
        Ok(provider
            .client
            .get(provider.base.join("key").unwrap())
            .bearer_auth(key))
    }

    pub(super) fn catalog(self, mut data: Value) -> Result<crate::tokens::Catalog> {
        if self == Self::OpenAI
            && let Some(rows) = data["data"].as_array_mut()
        {
            rows.retain(|row| {
                let id = row["id"].as_str().unwrap_or_default();
                ![
                    "embedding",
                    "moderation",
                    "transcribe",
                    "realtime",
                    "image",
                    "tts",
                    "audio",
                    "deep-research",
                ]
                .iter()
                .any(|s| id.contains(s))
                    && ![
                        "whisper",
                        "dall-e",
                        "sora",
                        "babbage",
                        "davinci",
                        "computer-use-",
                    ]
                    .iter()
                    .any(|s| id.starts_with(s))
            });
        }
        crate::tokens::catalog(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };

    #[test]
    fn routes_authentication_and_wire_payloads() {
        for (service, base) in [
            (Cloud::OpenRouter, "https://openrouter.ai/api/v1/"),
            (Cloud::OpenAI, "https://api.openai.com/v1/"),
            (Cloud::Anthropic, "https://api.anthropic.com/v1/"),
        ] {
            let anonymous = service.connect(None).unwrap();
            assert_eq!(
                anonymous.request(None).is_ok(),
                service == Cloud::OpenRouter
            );
            assert!(anonymous.request(Some(&json!({}))).is_err());
            let provider = service.connect(Some("demo-test".into())).unwrap();
            let listing = provider.request(None).unwrap();
            assert_eq!(
                listing.url().as_str().split('?').next().unwrap(),
                format!("{base}models")
            );
            match service {
                Cloud::Anthropic => {
                    assert_eq!(listing.headers()["x-api-key"], "demo-test");
                    assert!(listing.headers().contains_key("anthropic-version"));
                }
                Cloud::OpenRouter => assert!(!listing.headers().contains_key("authorization")),
                Cloud::OpenAI => assert_eq!(listing.headers()["authorization"], "Bearer demo-test"),
            }
            let message = json!({"model":"test","messages":[{"role":"user","content":"안녕"}],
                "max_tokens":321,"stream":true,"stream_options":{"include_usage":true},
                "reasoning":{"effort":"none"},"tools":[{"type":"function"}]});
            for server in [&provider, &provider.diagnostic_session()] {
                let req = server.request(Some(&message)).unwrap();
                assert_eq!(req.url().as_str(), format!("{base}chat/completions"));
                assert_eq!(req.headers()["authorization"], "Bearer demo-test");
                assert!(!req.headers().contains_key("x-api-key"));
                let payload: Value =
                    serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
                for k in ["model", "messages", "tools", "stream", "stream_options"] {
                    assert_eq!(message[k], payload[k]);
                }
                assert_eq!(
                    payload.get("reasoning").is_some(),
                    service == Cloud::OpenRouter
                );
                assert_eq!(
                    payload.get("max_tokens").is_none(),
                    service == Cloud::OpenAI
                );
                assert_eq!(
                    payload[if service == Cloud::OpenAI {
                        "max_completion_tokens"
                    } else {
                        "max_tokens"
                    }],
                    321
                );
            }
        }
    }

    // Only tests can point a service at another address.
    fn mock(
        service: Cloud,
        replies: Vec<(u16, Value)>,
    ) -> (Provider, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1/", listener.local_addr().unwrap());
        let mut provider = Provider::new(
            client(),
            Url::parse(&base).unwrap(),
            Some("demo-test".into()),
        )
        .unwrap();
        provider.cloud = Some(service);
        let server = thread::spawn(move || {
            replies
                .into_iter()
                .map(|(code, body)| {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    let mut request = Vec::new();
                    let mut bytes = [0; 4096];
                    loop {
                        let size = stream.read(&mut bytes).unwrap();
                        request.extend_from_slice(&bytes[..size]);
                        let text = String::from_utf8_lossy(&request).to_ascii_lowercase();
                        let Some((head, sent)) = text.split_once("\r\n\r\n") else {
                            continue;
                        };
                        let expected = head
                            .split_once("content-length: ")
                            .and_then(|(_, rest)| rest.lines().next()?.parse().ok())
                            .unwrap_or(0);
                        if sent.len() >= expected {
                            break;
                        }
                    }
                    let body = body.to_string();
                    write!(stream, "HTTP/1.1 {code} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    String::from_utf8(request).unwrap()
                })
                .collect()
        });
        (provider, server)
    }

    #[test]
    fn a_key_is_checked_without_a_generation() {
        let detail = json!({"data":{"label":"private-label","limit":10,"limit_remaining":0}});
        let (provider, server) = mock(
            Cloud::OpenRouter,
            vec![
                (200, detail),
                (200, json!({"data":{"limit":null,"limit_remaining":null}})),
                (401, json!({"error":{"message":"PRIVATE"}})),
                (403, json!({})),
                (500, json!({})),
            ],
        );
        assert_eq!(
            provider.check_key().unwrap(),
            json!({"valid":true,"limitReached":true})
        );
        assert_eq!(
            provider.check_key().unwrap(),
            json!({"valid":true,"limitReached":false})
        );
        for (status, kind) in [("401", "auth"), ("403", "auth"), ("500", "server")] {
            let error = provider.check_key().unwrap_err();
            assert!(
                error.contains(status) && !error.contains("PRIVATE"),
                "{error}"
            );
            assert_eq!(crate::failure::kind(&error), kind);
        }
        for request in server.join().unwrap() {
            assert!(request.starts_with("GET /v1/key HTTP/1.1\r\n"), "{request}");
            assert!(request.contains("authorization: Bearer demo-test\r\n"));
        }
        for service in [Cloud::OpenAI, Cloud::Anthropic] {
            let (provider, server) =
                mock(service, vec![(200, json!({"data":[]})), (401, json!({}))]);
            assert_eq!(
                provider.check_key().unwrap(),
                json!({"valid":true,"limitReached":false})
            );
            assert!(provider.check_key().is_err());
            for request in server.join().unwrap() {
                assert!(request.starts_with("GET /v1/models"), "{request}");
            }
        }
    }

    #[test]
    fn each_service_sends_and_reads_a_whole_answer() {
        let answer = json!({"choices":[{"message":{"content":"응답"},"finish_reason":"stop"}],"usage":{"completion_tokens":3}});
        for service in Cloud::ALL {
            let (provider, server) = mock(
                service,
                vec![
                    (200, answer.clone()),
                    (402, json!({"error":"PRIVATE"})),
                    (429, json!({"error":"PRIVATE"})),
                ],
            );
            let body = || json!({"model":"m","max_tokens":64,"messages":[{"role":"user","content":"안녕"}],"reasoning":{"effort":"none"}});
            let result = provider.generate(body(), &|| Ok(()), |_| Ok(())).unwrap();
            assert_eq!(result["reply"], "응답");
            for kind in ["credit", "rate"] {
                let error = provider
                    .generate(body(), &|| Ok(()), |_| Ok(()))
                    .unwrap_err();
                assert_eq!(crate::failure::kind(&error), kind);
                assert!(!error.contains("PRIVATE"));
            }
            assert!(provider.cooling_down());
            for request in server.join().unwrap() {
                let (head, body) = request.split_once("\r\n\r\n").unwrap();
                assert!(head.starts_with("POST /v1/chat/completions "));
                assert!(head.contains("authorization: Bearer demo-test"));
                let body: Value = serde_json::from_str(body).unwrap();
                assert_eq!(body["messages"][0]["content"], "안녕");
                assert_eq!(
                    body.get("reasoning").is_some(),
                    service == Cloud::OpenRouter
                );
                assert_eq!(
                    body.get("max_completion_tokens").is_some(),
                    service == Cloud::OpenAI
                );
            }
        }
    }

    #[test]
    fn openrouter_keeps_model_ids_independent_of_direct_providers() {
        assert_eq!(Cloud::parse("gemini"), None);
        let data = json!({"data":[{"id":"google/gemini-example"},{"id":"models/image-example"}]});
        assert_eq!(
            Cloud::OpenRouter
                .catalog(data)
                .unwrap()
                .into_keys()
                .collect::<Vec<_>>(),
            ["google/gemini-example", "models/image-example"]
        );
    }

    #[test]
    fn openai_catalog_excludes_non_chat_models() {
        let data =
            json!({"data":[{"id":"gpt-example"},{"id":"whisper-1"},{"id":"gpt-image-example"}]});
        assert_eq!(
            Cloud::OpenAI
                .catalog(data)
                .unwrap()
                .into_keys()
                .collect::<Vec<_>>(),
            ["gpt-example"]
        );
    }
}
