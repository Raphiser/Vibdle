//! MCP over stdio or Streamable HTTP. A session lives only for one work request.
use crate::{
    Result,
    extensions::network::{self, Connection},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
const VERSION: &str = "2025-11-25";
const LIMIT: u64 = 1_048_576;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

struct Frame {
    message: Value,
    response: mpsc::Sender<Result<Value>>,
}
pub struct Client {
    transport: Transport,
    id: u64,
}
enum Transport {
    Local(Local),
    Remote(Box<Remote>),
}
struct Remote {
    connection: Connection,
    session: Option<reqwest::header::HeaderValue>,
    version: Option<String>,
}
struct Local {
    child: Child,
    sender: mpsc::Sender<Frame>,
}
impl Drop for Local {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read(reader: &mut impl BufRead) -> Result<Value> {
    let mut line = String::new();
    let size = reader
        .take(LIMIT + 1)
        .read_line(&mut line)
        .map_err(|_| "MCP 응답 읽기 실패")?;
    if size == 0 || size as u64 > LIMIT {
        return Err("MCP 연결 종료 또는 응답 크기 초과".into());
    }
    serde_json::from_str(&line).map_err(|_| "MCP JSON 형식 오류".into())
}
fn send(out: &mut impl Write, v: &Value) -> Result<()> {
    writeln!(out, "{v}")
        .and_then(|_| out.flush())
        .map_err(|_| "MCP 전송 실패".into())
}

fn exchange(input: &mut impl BufRead, output: &mut impl Write, message: Value) -> Result<Value> {
    send(output, &message)?;
    if message.get("id").is_none() {
        return Ok(Value::Null);
    }
    loop {
        let v = read(input)?;
        if v["jsonrpc"] != "2.0" {
            return Err("MCP 프로토콜 오류".into());
        }
        if let Some(method) = v["method"].as_str() {
            if v.get("id").is_some() {
                let reply = if method == "ping" {
                    json!({"jsonrpc":"2.0","id":v["id"],"result":{}})
                } else {
                    json!({"jsonrpc":"2.0","id":v["id"],"error":{"code":-32601,"message":"Unsupported"}})
                };
                send(output, &reply)?;
            }
            continue;
        }
        if v["id"] != message["id"] || v.get("error").is_some() {
            return Err("MCP 서버에서 요청을 거부했습니다.".into());
        }
        return v.get("result").cloned().ok_or("MCP 결과 누락".into());
    }
}

impl Client {
    pub fn connect(config: &Config) -> Result<Self> {
        let mut cmd = Command::new(&config.command);
        cmd.args(&config.args).env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        let mut child = cmd
            .envs(&config.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "MCP 실행 파일을 확인하세요.")?;
        let mut input = BufReader::new(child.stdout.take().unwrap());
        let mut output = child.stdin.take().unwrap();
        let (sender, receiver) = mpsc::channel::<Frame>();
        let local = Local { child, sender };
        thread::Builder::new()
            .spawn(move || {
                for frame in receiver {
                    let response = exchange(&mut input, &mut output, frame.message);
                    if frame.response.send(response).is_err() {
                        break;
                    }
                }
            })
            .map_err(|_| "MCP 통신 초기화 실패")?;
        Self::initialize(Transport::Local(local))
    }
    pub fn remote(connection: Connection) -> Result<Self> {
        Self::initialize(Transport::Remote(Box::new(Remote {
            connection,
            session: None,
            version: None,
        })))
    }
    fn initialize(transport: Transport) -> Result<Self> {
        let mut client = Self { transport, id: 0 };
        let hello = client.request(
            "initialize",
            json!({"protocolVersion":VERSION,"capabilities":{},
            "clientInfo":{"name":"Vibdle","version":env!("CARGO_PKG_VERSION")}}),
        )?;
        if !matches!(
            hello["protocolVersion"].as_str(),
            Some(VERSION | "2025-06-18" | "2025-03-26" | "2024-11-05")
        ) || !hello["capabilities"]["tools"].is_object()
        {
            return Err("MCP 도구 또는 버전 미지원".into());
        }
        if let Transport::Remote(remote) = &mut client.transport {
            remote.version = hello["protocolVersion"].as_str().map(str::to_owned);
        }
        client.transmit(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        Ok(client)
    }
    fn transmit(&mut self, message: Value) -> Result<Value> {
        let local = match &mut self.transport {
            Transport::Local(local) => local,
            Transport::Remote(remote) => return remote.exchange(message),
        };
        let (tx, rx) = mpsc::channel();
        local
            .sender
            .send(Frame {
                message,
                response: tx,
            })
            .map_err(|_| "MCP 연결 종료")?;
        rx.recv_timeout(Duration::from_secs(20)).map_err(|_| {
            let _ = local.child.kill();
            "MCP 응답 시간 초과 · 자동 재시도 안 함".to_owned()
        })?
    }
    fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.transmit(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))
    }
    pub fn list(&mut self) -> Result<Vec<Value>> {
        let mut params = json!({});
        let mut tools = vec![];
        for _ in 0..16 {
            let page = self.request("tools/list", params)?;
            tools.extend_from_slice(page["tools"].as_array().ok_or("MCP 도구 목록 오류")?);
            let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                return Ok(tools);
            };
            params = json!({"cursor":cursor});
        }
        Err("MCP 목록 페이지 한도 초과".into())
    }
    pub fn call(&mut self, name: &str, args: &Value) -> Result<Value> {
        let reply = self.request("tools/call", json!({"name":name,"arguments":args}))?;
        if reply["isError"] == true {
            return Err("MCP 도구 실행에 실패했습니다.".into());
        }
        let result = if reply["structuredContent"].is_object() {
            reply["structuredContent"].clone()
        } else {
            let text = reply["content"]
                .as_array()
                .ok_or("MCP 결과 없음")?
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if text.is_empty() {
                return Err("MCP 텍스트 결과 없음".into());
            }
            Value::String(text)
        };
        if result.to_string().len() > 32768 {
            return Err("MCP 결과가 32 KiB를 초과했습니다. 조회 범위를 줄이세요.".into());
        }
        Ok(result)
    }
}

impl Remote {
    fn exchange(&mut self, message: Value) -> Result<Value> {
        let mut req = self
            .connection
            .request(reqwest::Method::POST)
            .header("Accept", "application/json, text/event-stream")
            .json(&message);
        if let Some(id) = &self.session {
            req = req.header("Mcp-Session-Id", id);
        }
        if let Some(version) = &self.version {
            req = req.header("MCP-Protocol-Version", version);
        }
        let response = network::send(req)?;
        if message["method"] == "initialize" {
            self.session = response.headers().get("Mcp-Session-Id").cloned();
        }
        let Some(id) = message.get("id") else {
            return Ok(Value::Null);
        };
        let streaming = response
            .headers()
            .get("Content-Type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.starts_with("text/event-stream"));
        let v = if streaming {
            let mut data = String::new();
            let mut lines = BufReader::new(response.take(LIMIT)).lines();
            loop {
                let line = lines
                    .next()
                    .ok_or("MCP 이벤트 종료")?
                    .map_err(|_| "MCP 이벤트 읽기 실패")?;
                if let Some(text) = line.strip_prefix("data:") {
                    data.push_str(text);
                    data.push('\n');
                }
                if line.is_empty() && !data.is_empty() {
                    let msg: Value =
                        serde_json::from_str(&data).map_err(|_| "MCP 이벤트 형식 오류")?;
                    if msg.get("id") == Some(id) && msg.get("method").is_none() {
                        break msg;
                    }
                    data.clear();
                }
            }
        } else {
            serde_json::from_str(&network::body(response, LIMIT)?)
                .map_err(|_| "MCP JSON 형식 오류")?
        };
        if v["jsonrpc"] != "2.0"
            || v.get("id") != Some(id)
            || v.get("error").is_some()
            || v.get("method").is_some()
        {
            return Err("MCP 서버 응답 오류".into());
        }
        v.get("result").cloned().ok_or("MCP 결과 누락".into())
    }
}

// A small offline MCP server shipped with Vibdle. No shell or filesystem tools.
pub fn serve() -> Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    while let Ok(req) = read(&mut input) {
        let Some(id) = req.get("id") else { continue };
        let result = match req["method"].as_str() {
            Some("initialize") => json!({"protocolVersion":VERSION,"capabilities":{"tools":{}},
                "serverInfo":{"name":"stats","version":"1.0.0"}}),
            Some("tools/list") => {
                json!({"tools":[{"name":"summary","description":"숫자 목록의 개수, 합계, 평균, 최솟값과 최댓값 계산",
                "inputSchema":{"type":"object","properties":{"values":{"type":"array","minItems":1,"maxItems":2048,"items":{"type":"number"}}},"required":["values"],"additionalProperties":false}}]})
            }
            Some("tools/call") if req["params"]["name"] == "summary" => {
                let values = req["params"]["arguments"]["values"]
                    .as_array()
                    .ok_or("숫자 배열 필요")?;
                let nums = values
                    .iter()
                    .map(Value::as_f64)
                    .collect::<Option<Vec<_>>>()
                    .ok_or("숫자 필요")?;
                let sum = nums.iter().sum::<f64>();
                if nums.is_empty() || !sum.is_finite() {
                    return Err("수치 범위 오류".into());
                }
                let stats = json!({"count":nums.len(),"sum":sum,"mean":sum/nums.len() as f64,
                    "min":nums.iter().copied().reduce(f64::min),"max":nums.iter().copied().reduce(f64::max)});
                json!({"structuredContent":stats,"content":[{"type":"text","text":stats.to_string()}]})
            }
            Some("ping") => json!({}),
            _ => {
                send(
                    &mut output,
                    &json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported"}}),
                )?;
                continue;
            }
        };
        send(
            &mut output,
            &json!({"jsonrpc":"2.0","id":id,"result":result}),
        )?;
    }
    Ok(())
}
