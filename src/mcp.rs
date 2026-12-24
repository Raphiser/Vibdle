//! MCP over stdio or Streamable HTTP. A session lives only for one work request.
use crate::{
    Result,
    extensions::network::{self, Connection},
    transport::Check,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
pub const TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 20 });
// An optional tool must not hold up every request for as long as a call may take.
pub const START: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
pub const SLOW: &str = "MCP 응답 시간 초과 · 자동 재시도 안 함";
const VERSION: &str = "2025-11-25";
const LIMIT: u64 = 1_048_576;

pub struct Config {
    pub command: String,
    pub args: Vec<String>,
    pub allowed_tools: Vec<String>,
    pub env: BTreeMap<String, String>,
}

struct Frame {
    message: Value,
    response: mpsc::Sender<Result<Value>>,
}
pub struct Client {
    transport: Transport,
    id: u64,
    // The longest wait for one reply.
    patience: Duration,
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
    stopped: bool,
}
impl Local {
    // Launchers such as npx start the real server as a child. Stop the whole
    // group. The launcher is not reaped yet, so its group ID cannot be reused.
    fn stop(&mut self) {
        self.stopped = true;
        #[cfg(unix)]
        groups::signal(self.child.id(), libc::SIGKILL);
        let _ = self.child.kill();
    }
    // Look without reaping, so the group ID stays valid until it is signalled.
    #[cfg(unix)]
    fn ended_within(&self, wait: Duration) -> bool {
        let deadline = Instant::now() + wait;
        loop {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let flags = libc::WEXITED | libc::WNOWAIT | libc::WNOHANG;
            let result =
                unsafe { libc::waitid(libc::P_PID, self.child.id() as _, &mut info, flags) };
            if result != 0 || unsafe { info.si_pid() } != 0 {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
    #[cfg(not(unix))]
    fn ended_within(&mut self, wait: Duration) -> bool {
        let deadline = Instant::now() + wait;
        while Instant::now() < deadline {
            if !matches!(self.child.try_wait(), Ok(None)) {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        false
    }
}
impl Drop for Local {
    fn drop(&mut self) {
        if !self.stopped {
            // Ending the input is how a client says goodbye over stdio. Give the
            // server a moment to save its state and close its own connections.
            self.sender = mpsc::channel().0;
            if !self.ended_within(Duration::from_millis(500)) {
                #[cfg(unix)]
                {
                    groups::signal(self.child.id(), libc::SIGTERM);
                    self.ended_within(Duration::from_millis(300));
                }
            }
        }
        self.stop();
        #[cfg(unix)]
        groups::remove(self.child.id());
        let _ = self.child.wait();
    }
}

// Tools run in their own process groups, so Ctrl+C in the terminal does not
// reach them. Stop them when Vibdle itself is told to stop.
#[cfg(unix)]
mod groups {
    use std::sync::{
        Once,
        atomic::{AtomicI32, Ordering},
    };
    static LIVE: [AtomicI32; 256] = [const { AtomicI32::new(0) }; 256];

    pub fn signal(group: u32, signal: libc::c_int) {
        if let Ok(group) = i32::try_from(group) {
            // The group was created for this child alone.
            unsafe { libc::kill(-group, signal) };
        }
    }
    // Only async-signal-safe calls. The default action then ends Vibdle.
    extern "C" fn finish(number: libc::c_int) {
        for slot in &LIVE {
            let group = slot.load(Ordering::SeqCst);
            if group > 0 {
                unsafe { libc::kill(-group, libc::SIGKILL) };
            }
        }
        unsafe {
            libc::signal(number, libc::SIG_DFL);
            libc::raise(number);
        }
    }
    pub fn add(group: u32) {
        static HANDLERS: Once = Once::new();
        HANDLERS.call_once(|| {
            for number in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
                let handler = finish as extern "C" fn(libc::c_int);
                unsafe {
                    // Keep ignoring what the parent asked to ignore, as nohup does.
                    if libc::signal(number, handler as libc::sighandler_t) == libc::SIG_IGN {
                        libc::signal(number, libc::SIG_IGN);
                    }
                }
            }
        });
        let Ok(group) = i32::try_from(group) else {
            return;
        };
        for slot in &LIVE {
            if slot
                .compare_exchange(0, group, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return;
            }
        }
    }
    pub fn remove(group: u32) {
        let Ok(group) = i32::try_from(group) else {
            return;
        };
        for slot in &LIVE {
            let _ = slot.compare_exchange(group, 0, Ordering::SeqCst, Ordering::SeqCst);
        }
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
    pub fn connect(config: &Config, patience: Duration, check: &Check<'_>) -> Result<Self> {
        let mut cmd = Command::new(&config.command);
        cmd.args(&config.args).env_clear();
        for key in ["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        let mut child = cmd
            .envs(&config.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "MCP 실행 파일을 확인하세요.")?;
        #[cfg(unix)]
        groups::add(child.id());
        let mut input = BufReader::new(child.stdout.take().unwrap());
        let mut output = child.stdin.take().unwrap();
        let (sender, receiver) = mpsc::channel::<Frame>();
        let local = Local {
            child,
            sender,
            stopped: false,
        };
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
        Self::initialize(Transport::Local(local), patience, check)
    }
    pub fn remote(connection: Connection, patience: Duration, check: &Check<'_>) -> Result<Self> {
        let remote = Remote {
            connection,
            session: None,
            version: None,
        };
        Self::initialize(Transport::Remote(Box::new(remote)), patience, check)
    }
    fn initialize(transport: Transport, patience: Duration, check: &Check<'_>) -> Result<Self> {
        let mut client = Self {
            transport,
            id: 0,
            patience,
        };
        let hello = client.request(
            "initialize",
            json!({"protocolVersion":VERSION,"capabilities":{},
            "clientInfo":{"name":"Vibdle","version":env!("CARGO_PKG_VERSION")}}),
            check,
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
        client.transmit(
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            check,
        )?;
        Ok(client)
    }
    fn transmit(&mut self, message: Value, check: &Check<'_>) -> Result<Value> {
        let local = match &mut self.transport {
            Transport::Local(local) => local,
            Transport::Remote(remote) => return remote.exchange(message, self.patience, check),
        };
        let (tx, rx) = mpsc::channel();
        local
            .sender
            .send(Frame {
                message,
                response: tx,
            })
            .map_err(|_| "MCP 연결 종료")?;
        let deadline = Instant::now() + self.patience;
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(reply) => return reply,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err("MCP 연결 종료".into()),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let result = if Instant::now() >= deadline {
                        Err(SLOW.to_owned())
                    } else {
                        check()
                    };
                    if let Err(error) = result {
                        local.stop();
                        return Err(error);
                    }
                }
            }
        }
    }
    fn request(&mut self, method: &str, params: Value, check: &Check<'_>) -> Result<Value> {
        self.id += 1;
        self.transmit(
            json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}),
            check,
        )
    }
    pub fn list(&mut self, check: &Check<'_>) -> Result<Vec<Value>> {
        let mut params = json!({});
        let mut tools = vec![];
        for _ in 0..16 {
            let page = self.request("tools/list", params, check)?;
            tools.extend_from_slice(page["tools"].as_array().ok_or("MCP 도구 목록 오류")?);
            let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                return Ok(tools);
            };
            params = json!({"cursor":cursor});
        }
        Err("MCP 목록 페이지 한도 초과".into())
    }
    pub fn call(&mut self, name: &str, args: &Value, check: &Check<'_>) -> Result<Value> {
        self.patience = TIMEOUT;
        let reply = self.request("tools/call", json!({"name":name,"arguments":args}), check)?;
        let text = || {
            reply["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        };
        if reply["isError"] == true {
            // The server's own explanation, such as a wrong date format.
            let reason: String = text()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .filter(|c| !c.is_control())
                .take(300)
                .collect();
            return Err(if reason.is_empty() {
                "MCP 도구 실행에 실패했습니다.".into()
            } else {
                format!("MCP 도구 실행에 실패했습니다. 서버 메시지: {reason}")
            });
        }
        let result = if reply["structuredContent"].is_object() {
            reply["structuredContent"].clone()
        } else {
            if !reply["content"].is_array() {
                return Err("MCP 결과 없음".into());
            }
            let text = text();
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
    fn exchange(&mut self, message: Value, patience: Duration, check: &Check<'_>) -> Result<Value> {
        let deadline = Instant::now() + patience;
        let check: &Check<'_> = &|| {
            check()?;
            if Instant::now() >= deadline {
                return Err(SLOW.into());
            }
            Ok(())
        };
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
        let response = self.connection.send(req, check)?;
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
                    .map_err(|_| check().err().unwrap_or("MCP 이벤트 읽기 실패".into()))?;
                if let Some(text) = line.strip_prefix("data:") {
                    data.push_str(text);
                    data.push('\n');
                }
                // An event without data only announces an ID to resume from.
                if line.is_empty() && data.trim().is_empty() {
                    data.clear();
                } else if line.is_empty() {
                    let msg: Value =
                        serde_json::from_str(&data).map_err(|_| "MCP 이벤트 형식 오류")?;
                    if msg.get("id") == Some(id) && msg.get("method").is_none() {
                        break msg;
                    }
                    data.clear();
                }
            }
        } else {
            let raw = network::body(response, LIMIT).map_err(|e| check().err().unwrap_or(e))?;
            serde_json::from_str(&raw).map_err(|_| "MCP JSON 형식 오류")?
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

// Let the server free the session. The answer does not depend on it, so a slow
// server is not waited for.
impl Drop for Remote {
    fn drop(&mut self) {
        const WAIT: Duration = Duration::from_millis(500);
        let Some(session) = self.session.take() else {
            return;
        };
        let mut req = self
            .connection
            .request(reqwest::Method::DELETE)
            .timeout(WAIT)
            .header("Mcp-Session-Id", session);
        if let Some(version) = &self.version {
            req = req.header("MCP-Protocol-Version", version);
        }
        let _ = self.connection.probe(req, &|| Ok(()));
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

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::time::Instant;

    // A scripted server. The client numbers its requests 1, 2 and 3.
    pub(crate) fn script(tool: &str, call: &str) -> Config {
        let hello = json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":VERSION,"capabilities":{"tools":{}}}});
        let list = format!(r#"{{"jsonrpc":"2.0","id":2,"result":{{"tools":[{tool}]}}}}"#);
        Config {
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                format!("read a; echo '{hello}'; read a; read a; echo '{list}'; read a; {call}"),
            ],
            allowed_tools: vec!["run".into()],
            env: BTreeMap::from([("GIVEN".into(), "configured".into())]),
        }
    }
    const TOOL: &str = r#"{"name":"run","inputSchema":{"type":"object"}}"#;
    fn reply(result: &str) -> String {
        format!(r#"echo "{{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{result}}}""#)
    }
    fn call(script_call: &str, check: &Check<'_>) -> Result<Value> {
        let mut client = Client::connect(&script(TOOL, script_call), TIMEOUT, check)?;
        assert_eq!(client.list(check)?.len(), 1);
        client.call("run", &json!({}), check)
    }

    #[test]
    fn servers_receive_only_the_configured_environment() {
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
        let output = call(
            &reply(r#"{\"structuredContent\":{\"given\":\"$GIVEN\",\"parent\":\"$CARGO_MANIFEST_DIR$VIBDLE_CONFIG_DIR\"}}"#),
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(output, json!({"given":"configured","parent":""}));
    }

    #[test]
    fn tool_errors_keep_the_reason_and_results_are_bounded() {
        let error = call(
            &reply(r#"{\"isError\":true,\"content\":[{\"type\":\"text\",\"text\":\"날짜는 YYYY-MM-DD 형식\"}]}"#),
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(error.contains("날짜는 YYYY-MM-DD 형식"), "{error}");
        let long = call(
            &reply(r#"{\"content\":[{\"type\":\"text\",\"text\":\"$(printf '%033000d' 0)\"}]}"#),
            &|| Ok(()),
        );
        assert!(long.unwrap_err().contains("32 KiB"));
    }

    #[test]
    fn a_tool_may_finish_its_own_work_before_it_ends() {
        let file = std::env::temp_dir().join(format!("vibdle-mcp-{}", getrandom::u64().unwrap()));
        // After the call, wait for the end of input and then save something.
        let last = format!(
            "{}; read a; sleep 0.2; echo saved > '{}'",
            reply(r#"{\"structuredContent\":{}}"#),
            file.display()
        );
        call(&last, &|| Ok(())).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "saved\n");
        std::fs::remove_file(&file).unwrap();
        // One that ignores the end of its input is still stopped.
        let started = Instant::now();
        let stuck = format!(
            "{}; trap '' TERM; while :; do sleep 1; done",
            reply(r#"{\"structuredContent\":{}}"#)
        );
        call(&stuck, &|| Ok(())).unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_silent_or_stopped_tool_ends_with_its_child_processes() {
        for cancel in [false, true] {
            let file =
                std::env::temp_dir().join(format!("vibdle-mcp-{}", getrandom::u64().unwrap()));
            let hang = format!("sleep 30 & echo $! > '{}'; wait", file.display());
            let started = Instant::now();
            let check = || {
                if cancel && file.exists() {
                    Err("중단".to_owned())
                } else {
                    Ok(())
                }
            };
            let error = call(&hang, &check).unwrap_err();
            assert!(started.elapsed() < TIMEOUT + Duration::from_secs(3));
            assert_eq!(cancel, error == "중단", "{error}");
            assert!(cancel || error.contains("자동 재시도 안 함"));
            let child = std::fs::read_to_string(&file).unwrap();
            std::fs::remove_file(&file).unwrap();
            let gone = (0..50).any(|_| {
                thread::sleep(Duration::from_millis(20));
                !Command::new("/bin/kill")
                    .args(["-0", child.trim()])
                    .stderr(Stdio::null())
                    .status()
                    .unwrap()
                    .success()
            });
            assert!(gone, "the launcher's child is still running");
        }
    }
}
