use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    sync::{Arc, Condvar, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(10);

#[cfg(feature = "cloud")]
const CLOUD_SERVICES: [&str; 3] = ["openrouter", "openai", "anthropic"];

// Never read or write the developer's own settings, conversations or slots.
fn isolate(command: &mut Command) {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let root = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("ui-{}-{id}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    for key in [
        "HOME",
        "USERPROFILE",
        "VIBDLE_CONFIG_DIR",
        "TMPDIR",
        "TEMP",
        "TMP",
    ] {
        command.env(key, &root);
    }
    for key in [
        "RIZZ_CONFIG_DIR",
        "VIBDLE_LANGUAGE",
        "RIZZ_LANGUAGE",
        "VIBDLE_LANGUAGE_REPAIR",
        "RIZZ_LANGUAGE_REPAIR",
    ] {
        command.env_remove(key);
    }
}

fn cli() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_vibdle"));
    command
        .env("VIBDLE_AUTO_DIAGNOSE", "0")
        .env("VIBDLE_LOCAL_BASE_URL", "http://127.0.0.1:0/v1")
        .env_remove("VIBDLE_LOCAL_API_KEY")
        .env_remove("RIZZ_LOCAL_API_KEY")
        .env("VIBDLE_KEY_STORAGE", "memory")
        .env_remove("OPENROUTER_API_KEY")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("GEMINI_API_KEY");
    isolate(&mut command);
    command
}

struct Ui {
    child: Child,
    host: String,
    origin: String,
    token: String,
    launch: String,
    cookie: String,
}

impl Ui {
    fn start(mut command: Command, profile: &str) -> Self {
        let mut ui = Self {
            child: command
                .args([profile, "ui"])
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
            host: String::new(),
            origin: String::new(),
            token: String::new(),
            launch: String::new(),
            cookie: String::new(),
        };
        let mut stdout = BufReader::new(ui.child.stdout.take().unwrap());
        let (send, recv) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            stdout.read_line(&mut line).unwrap();
            let _ = send.send(line);
        });
        let url = recv.recv_timeout(TIMEOUT).expect("UI startup URL");
        let (origin, key) = url.trim().split_once("/?key=").unwrap();
        assert!(key.len() >= 32);
        ui.origin = origin.to_owned();
        ui.launch = format!("/?key={key}");
        ui.host = ui.origin.strip_prefix("http://").unwrap().to_owned();
        let port = ui.host.strip_prefix("127.0.0.1:").unwrap();
        assert!(port.parse::<u16>().unwrap() > 0);
        let entry = ui.page(&ui.launch, "");
        assert_eq!(entry.status(), 303, "{}", entry.text());
        assert_eq!(entry.headers["location"], "/");
        let (cookie, flags) = entry.headers["set-cookie"].split_once(';').unwrap();
        assert!(flags.contains("HttpOnly") && flags.contains("SameSite=Strict"));
        assert!(!cookie.contains(key));
        ui.cookie = cookie.to_owned();
        let page = ui.page("/", &ui.cookie);
        assert_eq!(page.status(), 200);
        assert!(!page.text().contains("__VIBDLE_TOKEN__"));
        ui.token = page
            .text()
            .split_once("name=\"vibdle-token\" content=\"")
            .and_then(|(_, rest)| rest.split_once('"'))
            .map(|(token, _)| token.to_owned())
            .expect("UI session token");
        assert!(ui.token.len() >= 32);
        assert!(!url.contains(&ui.token) && !ui.cookie.contains(&ui.token));
        ui
    }

    fn page(&self, path: &str, cookie: &str) -> Http {
        self.raw(&format!(
            "GET {path} HTTP/1.1\r\nHost: {}\r\nCookie: other=1; {cookie}\r\n\r\n",
            self.host
        ))
    }

    fn raw(&self, request: &str) -> Http {
        let mut stream = TcpStream::connect(&self.host).unwrap();
        configure(&stream);
        stream.write_all(request.as_bytes()).unwrap();
        Http::read(stream)
    }

    fn get(&self, path: &str) -> Http {
        self.raw(&format!(
            "GET {path} HTTP/1.1\r\nHost: {}\r\nX-Vibdle-Token: {}\r\n\r\n",
            self.host, self.token,
        ))
    }

    fn post(&self, path: &str, body: Value) -> Http {
        self.post_from(path, body, &self.origin, "application/json")
    }

    fn post_from(&self, path: &str, body: Value, origin: &str, content_type: &str) -> Http {
        let data = body.to_string();
        self.raw(&format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nX-Vibdle-Token: {}\r\nOrigin: {origin}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\r\n{data}",
            self.host, self.token, data.len(),
        ))
    }
}

impl Drop for Ui {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// A test must fail, not hang, when the program never connects.
fn accept(listener: &TcpListener) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                listener.set_nonblocking(false).unwrap();
                configure(&stream);
                return stream;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "missing upstream request");
                thread::sleep(Duration::from_millis(2));
            }
            Err(error) => panic!("{error}"),
        }
    }
}

fn configure(stream: &TcpStream) {
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(TIMEOUT)).unwrap();
    stream.set_write_timeout(Some(TIMEOUT)).unwrap();
}

struct Http {
    line: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Http {
    fn read(stream: TcpStream) -> Self {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        let mut headers = HashMap::new();
        loop {
            let mut header = String::new();
            assert!(reader.read_line(&mut header).unwrap() > 0);
            if header == "\r\n" {
                break;
            }
            let (name, value) = header.split_once(':').unwrap();
            headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
        }
        let size = headers
            .get("content-length")
            .map_or(0, |n| n.parse().unwrap());
        let mut body = vec![0; size];
        reader.read_exact(&mut body).unwrap();
        if headers
            .get("content-type")
            .is_some_and(|s| s.starts_with("application/x-ndjson"))
        {
            reader.read_to_end(&mut body).unwrap();
        }
        Self {
            line,
            headers,
            body,
        }
    }

    fn assert_success(&self) {
        assert_eq!(self.status(), 200, "{}", self.text());
    }
    fn status(&self) -> u16 {
        self.line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap()
    }

    fn text(&self) -> &str {
        str::from_utf8(&self.body).unwrap()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn assert_error(&self, status: u16) {
        assert_eq!(self.status(), status, "{}", self.text());
        assert!(self.json()["error"].as_str().is_some_and(|s| !s.is_empty()));
    }
}

#[test]
fn ui_requires_a_loopback_session_and_serves_embedded_assets() {
    let ui = Ui::start(cli(), "local");
    let second_ui = Ui::start(cli(), "local");
    assert_ne!(ui.token, second_ui.token);
    let base = format!("Host: {}\r\n", ui.host);
    ui.raw(&format!("GET /api/status HTTP/1.1\r\n{base}\r\n"))
        .assert_error(403);
    ui.raw(&format!(
        "GET /api/status HTTP/1.1\r\n{base}X-Vibdle-Token: {}\r\n\r\n",
        second_ui.token
    ))
    .assert_error(403);
    // Only the Host is wrong. A page on another site can point its own name at
    // this computer, and the browser would then send everything else.
    let port = ui.host.rsplit(':').next().unwrap();
    for host in ["localhost", &format!("example.test:{port}")] {
        for path in ["/", "/api/status"] {
            let refused = ui.raw(&format!(
                "GET {path} HTTP/1.1\r\nHost: {host}\r\nCookie: {}\r\nX-Vibdle-Token: {}\r\n\r\n",
                ui.cookie, ui.token
            ));
            assert_eq!(refused.status(), 403, "{host}{path}");
            assert!(!refused.text().contains(&ui.token));
        }
    }
    // Another local user can reach the port, but never the page or its token.
    for (path, cookie) in [
        ("/", ""),
        ("/index.html", ""),
        ("/", second_ui.cookie.as_str()),
        (ui.launch.as_str(), ""),
        ("/?key=", ""),
        ("/?key=wrong", ""),
    ] {
        let page = ui.page(path, cookie);
        assert_eq!(page.status(), 403, "{path}");
        assert!(!page.text().contains(&ui.token));
        assert!(!page.headers.contains_key("set-cookie"));
    }
    // The browser that is already connected may reload or reopen the address.
    let again = ui.page(&ui.launch, &ui.cookie);
    assert_eq!(
        (again.status(), again.headers["location"].as_str()),
        (303, "/")
    );
    assert_eq!(
        second_ui
            .page("/", &format!("{}; {}", ui.cookie, second_ui.cookie))
            .status(),
        200
    );
    let page = ui.page("/", &ui.cookie);
    assert_eq!(page.headers["cache-control"], "no-store");
    assert_eq!(page.headers["x-dns-prefetch-control"], "off");
    assert!(
        page.headers["content-security-policy"]
            .split(';')
            .any(|directive| directive.trim() == "script-src 'self'")
    );
    assert!(!page.headers.contains_key("access-control-allow-origin"));
    assert!(
        page.text()
            .contains("<title>Vibdle by Raphiser · 워크스페이스</title>")
    );
    assert!(page.text().contains("href=\"app-icon.png\""));
    assert!(page.text().contains("src=\"fold.png\""));
    for path in ["/app-icon.png", "/fold.png"] {
        let image = ui.get(path);
        assert_eq!(image.status(), 200, "{path}");
        assert_eq!(image.headers["content-type"], "image/png");
        assert!(image.body.starts_with(b"\x89PNG\r\n\x1a\n"));
    }
    for (path, content_type) in [
        ("/style.css", "text/css"),
        ("/icons.js", "javascript"),
        ("/load.js", "javascript"),
        ("/app.js", "javascript"),
        ("/workspace.js", "javascript"),
        ("/turns.js", "javascript"),
        ("/conversations.js", "javascript"),
        ("/cloud.js", "javascript"),
        ("/workspace.css", "text/css"),
        ("/desk.js", "javascript"),
        ("/desk.css", "text/css"),
        ("/personal.js", "javascript"),
        ("/personal-language.js", "javascript"),
        ("/personal.css", "text/css"),
        ("/answers.js", "javascript"),
        ("/guidance.js", "javascript"),
        ("/task-engine.js", "javascript"),
        ("/office.js", "javascript"),
        ("/artifacts.js", "javascript"),
        ("/quality.js", "javascript"),
        ("/grounding.js", "javascript"),
        ("/files.js", "javascript"),
        ("/vendor/marked.umd.js", "javascript"),
        ("/vendor/purify.min.js", "javascript"),
        ("/vendor/pdf.min.mjs", "javascript"),
        ("/vendor/pdf.worker.min.mjs", "javascript"),
        ("/extensions.js", "javascript"),
        ("/lucide-LICENSE.txt", "text/plain"),
        ("/vendor/pdfjs-dist-LICENSE.txt", "text/plain"),
        ("/vendor/marked-LICENSE.txt", "text/plain"),
        ("/vendor/dompurify-LICENSE.txt", "text/plain"),
    ] {
        let asset = ui.get(path);
        assert_eq!(asset.status(), 200, "{path}");
        assert!(asset.headers["content-type"].contains(content_type));
        assert!(!asset.body.is_empty());
        assert!(!asset.text().contains(&ui.token));
    }
    let status = ui.get("/api/status");
    assert_eq!(status.status(), 200);
    assert_eq!(status.json()["profile"], "local");
    assert_eq!(status.json()["maxAgents"], 3);
    assert!(status.json()["keyConfigured"].is_boolean());
    assert_eq!(ui.get("/api/agents").json(), json!({"states":[]}));
    // A reviewer cannot acquire tools, attachments, history or recursive
    // suggestions by switching a flag in a normal chat request.
    for extra in [
        json!({"guidance":true}),
        json!({"liveSettings":true}),
        json!({"pinMode":false}),
        json!({"reviewStage":"unknown"}),
        json!({"documents":"file"}),
        json!({"history":[{"role":"user","content":"question"},{"role":"assistant","content":"answer"}]}),
    ] {
        let mut body = json!({"model":"demo","history":[],"reviewStage":"quality","prompt":"review","pinMode":true});
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        ui.post("/api/chat", body).assert_error(400);
    }
    let model = json!({"model":"demo"});
    ui.post_from(
        "/api/probe",
        model.clone(),
        "http://example.invalid",
        "application/json",
    )
    .assert_error(403);
    ui.post_from("/api/probe", model, &ui.origin, "text/plain")
        .assert_error(415);
    ui.raw(&format!(
        "POST /api/probe HTTP/1.1\r\n{base}X-Vibdle-Token: {}\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n",
        ui.token
    ))
    .assert_error(403);
    ui.post(
        "/api/chat",
        json!({"model":"demo","prompt":"x","history":[],"profile":"openrouter"}),
    )
    .assert_error(400);
    ui.raw(&format!(
        "POST /api/chat HTTP/1.1\r\n{base}X-Vibdle-Token: {}\r\nOrigin: {}\r\nContent-Type: application/json\r\nContent-Length: 1000000000\r\n\r\n",
        ui.token, ui.origin
    ))
    .assert_error(413);
}

fn upstream(stream: TcpStream, observed: mpsc::Sender<String>, release: &(Mutex<bool>, Condvar)) {
    configure(&stream);
    let mut reply = stream.try_clone().unwrap();
    let request = Http::read(stream);
    let (status, data) = if request.line.starts_with("GET /v1/models ") {
        ("200 OK", json!({"data":[{"id":"demo"},{"id":"demo"}]}))
    } else if request.line.starts_with("GET /metrics ") {
        ("404 Not Found", json!({}))
    } else {
        assert!(request.line.starts_with("POST /v1/chat/completions "));
        let body = request.json();
        assert_eq!(body["model"], "demo");
        let messages = body["messages"].as_array().unwrap();
        let last = messages.last().unwrap();
        if body["tools"].is_array() {
            let message = if last["role"] == "tool" {
                json!({"content":last["content"]})
            } else {
                json!({"role":"assistant","tool_calls":[{"id":"test-call","type":"function","function":{"name":"lookup_test_code","arguments":"{}"}}]})
            };
            (
                "200 OK",
                json!({"choices":[{"message":message,"finish_reason":if last["role"] == "tool" { "stop" } else { "tool_calls" }}]}),
            )
        } else {
            let prompt = last["content"].as_str().unwrap();
            if prompt == "새 질문" {
                assert_eq!(messages.len(), 18);
                assert_eq!(messages[0]["role"], "system");
                assert_eq!(messages[1]["content"], "질문 1");
                assert_eq!(messages[16]["content"], "답변 8");
            } else {
                assert_eq!(messages.len(), 2);
                assert!(
                    messages[0]["content"]
                        .as_str()
                        .unwrap()
                        .contains("English only")
                );
                observed.send(prompt.to_owned()).unwrap();
                let (ready, wake) = release;
                let (_ready, timeout) = wake
                    .wait_timeout_while(ready.lock().unwrap(), TIMEOUT, |ready| !*ready)
                    .unwrap();
                assert!(!timeout.timed_out());
            }
            if prompt == "task 1" {
                (
                    "429 Too Many Requests",
                    json!({"error":"synthetic private upstream detail"}),
                )
            } else {
                (
                    "200 OK",
                    json!({"choices":[{"message":{"content":format!("reply: {prompt}")},"finish_reason":"stop"}]}),
                )
            }
        }
    };
    let data = data.to_string();
    write!(
        reply,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
        data.len()
    )
    .unwrap();
}

#[test]
fn ui_dispatches_models_chat_probe_and_ordered_agents() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut command = cli();
    command.env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let mut other = cli();
    // Processes of one user share a temporary directory and its worker slots.
    let shared = command
        .get_envs()
        .find_map(|(key, value)| (key == "TMPDIR").then_some(value?.to_owned()))
        .unwrap();
    for key in ["TMPDIR", "TEMP", "TMP"] {
        other.env(key, &shared);
    }
    other.env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let second = Ui::start(other, "local");
    let (observed, pending) = mpsc::channel();
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let mock_release = Arc::clone(&release);
    let worker = thread::spawn(move || {
        let deadline = Instant::now() + TIMEOUT;
        thread::scope(|scope| {
            for _ in 0..12 {
                let stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "missing upstream request");
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("{error}"),
                    }
                };
                let observed = observed.clone();
                let release = Arc::clone(&mock_release);
                scope.spawn(move || upstream(stream, observed, &release));
            }
        });
    });
    let ui = Ui::start(command, "local");
    assert_eq!(
        ui.get("/api/models").json(),
        json!({"models":["demo"],"keyRevision":0})
    );
    let history: Vec<_> = (0..9)
        .flat_map(|index| {
            [
                json!({"role":"user","content":format!("질문 {index}")}),
                json!({"role":"assistant","content":format!("답변 {index}")}),
            ]
        })
        .collect();
    assert_eq!(
        ui.post(
            "/api/chat",
            json!({"model":"demo","prompt":"새 질문","history":history})
        )
        .json(),
        json!({"reply":"reply: 새 질문","truncated":false,"maxTokens":16384})
    );
    assert_eq!(
        ui.post("/api/probe", json!({"model":"demo"})).json(),
        json!({"ok":true})
    );

    thread::scope(|scope| {
        let batch = scope.spawn(|| {
            ui.post(
                "/api/agents",
                json!({"model":"demo","batchId":42,"tasks":["task 0","task 1","task 2","task 3"]}),
            )
        });
        let mut first_wave: Vec<_> = (0..3)
            .map(|_| pending.recv_timeout(TIMEOUT).unwrap())
            .collect();
        first_wave.sort();
        assert_eq!(first_wave, ["task 0", "task 1", "task 2"]);
        let live = ui.get("/api/agents").json();
        assert_eq!(live["batchId"], 42);
        assert_eq!(
            live["states"],
            json!(["running", "running", "running", "queued"])
        );
        let target = json!({"server":"기본 서버","model":"demo"});
        assert_eq!(live["routes"], json!([target, target, target, null]));
        // A working model server may have no metrics endpoint.
        let load = ui.get("/api/load").json();
        assert_eq!(load["servers"][0]["online"], true);
        assert!(load["servers"][0]["load"].is_null());
        assert_eq!(load["servers"][0]["inFlight"], 3);
        ui.post(
            "/api/agents",
            json!({"model":"demo","tasks":["concurrent"]}),
        )
        .assert_error(409);
        let another = scope.spawn(|| {
            second.post(
                "/api/agents",
                json!({"model":"demo","tasks":["second process"]}),
            )
        });
        let deadline = Instant::now() + TIMEOUT;
        while second.get("/api/agents").json()["states"] == json!([]) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            second.get("/api/agents").json()["states"],
            json!(["queued"])
        );
        assert!(pending.recv_timeout(Duration::from_millis(100)).is_err());
        let (ready, wake) = &*release;
        *ready.lock().unwrap() = true;
        wake.notify_all();

        let response = batch.join().unwrap();
        assert_eq!(response.status(), 200);
        let results = response.json();
        assert_eq!(results["routes"], json!([target, target, target, target]));
        assert_eq!(results["results"].as_array().unwrap().len(), 4);
        assert_eq!(
            results["results"][0],
            json!({"reply":"reply: task 0","truncated":false,"maxTokens":16384})
        );
        assert!(
            results["results"][1]["error"]
                .as_str()
                .unwrap()
                .contains("429")
        );
        assert!(
            !response
                .text()
                .contains("synthetic private upstream detail")
        );
        assert_eq!(
            results["results"][2],
            json!({"reply":"reply: task 2","truncated":false,"maxTokens":16384})
        );
        assert_eq!(
            results["results"][3],
            json!({"reply":"reply: task 3","truncated":false,"maxTokens":16384})
        );
        assert_eq!(another.join().unwrap().status(), 200);
        let mut more = [
            pending.recv_timeout(TIMEOUT).unwrap(),
            pending.recv_timeout(TIMEOUT).unwrap(),
        ];
        more.sort();
        assert_eq!(more, ["second process", "task 3"]);
        assert_eq!(
            ui.get("/api/agents").json()["states"],
            json!(["done", "error", "done", "done"])
        );
    });
    worker.join().unwrap();
}

#[cfg(feature = "cloud")]
#[test]
fn openrouter_ui_starts_without_a_key_and_can_clear_its_session_key() {
    let dir = std::env::temp_dir().join(format!("vibdle-keys-{}", getrandom::u64().unwrap()));
    let mut cmd = cli();
    cmd.env("VIBDLE_CONFIG_DIR", &dir);
    let ui = Ui::start(cmd, "openrouter");
    ui.get("/api/load").assert_error(404);
    ui.get("/api/servers").assert_error(404);
    ui.post("/api/servers", json!({"servers":[]}))
        .assert_error(404);
    let initial = ui.get("/api/status").json();
    assert_eq!(initial["provider"], "openrouter");
    assert_eq!(initial["profile"], "openrouter");
    assert_eq!(initial["keyConfigured"], false);
    assert_eq!(initial["keyRevision"], 0);
    assert_eq!(
        initial["providers"].as_array().unwrap().len(),
        CLOUD_SERVICES.len()
    );
    for (route, body) in [
        (
            "/api/chat",
            json!({"model":"demo","prompt":"sample","history":[]}),
        ),
        ("/api/probe", json!({"model":"demo"})),
        ("/api/diagnose", json!({"model":"demo"})),
        ("/api/agents", json!({"model":"demo","tasks":["sample"]})),
    ] {
        ui.post(route, body).assert_error(403);
    }
    for (revision, key) in [
        (1, "sk-or-v1-session-test"),
        (2, "sk-or-v1-replacement-test"),
    ] {
        let status = ui.post("/api/key", json!({"key":key})).json();
        assert_eq!(status["keyConfigured"], true);
        assert_eq!(status["keyRevision"], revision);
        assert!(!status.to_string().contains(key));
    }
    assert_eq!(ui.get("/api/status").json()["keyRevision"], 2);
    ui.post(
        "/api/chat",
        json!({"model":"demo","keyRevision":1,"history":[],"prompt":"continue"}),
    )
    .assert_error(409);
    ui.post(
        "/api/agents",
        json!({"model":"demo","keyRevision":1,"tasks":["task"]}),
    )
    .assert_error(409);
    ui.post("/api/diagnose", json!({"model":"demo","keyRevision":1}))
        .assert_error(409);
    ui.post("/api/probe", json!({"model":"demo","keyRevision":1}))
        .assert_error(409);
    let cleared = ui.post("/api/key", json!({"key":""})).json();
    assert_eq!(cleared["keyConfigured"], false);
    assert_eq!(cleared["keyRevision"], 3);
    ui.post("/api/probe", json!({"model":"demo"}))
        .assert_error(403);

    let mut command = cli();
    command
        .env("VIBDLE_CONFIG_DIR", &dir)
        .env("OPENROUTER_API_KEY", "sk-or-v1-env-test");
    let from_env = Ui::start(command, "openrouter");
    assert_eq!(from_env.get("/api/status").json()["keyConfigured"], true);
    drop(from_env);
    drop(ui);
    if dir.exists() {
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(not(feature = "cloud"))]
#[test]
fn local_only_build_rejects_openrouter_ui() {
    let output = cli().args(["openrouter", "ui"]).output().unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}

#[test]
fn token_preferences_apply_to_chat_stream_and_agents() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut command = cli();
    command.env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let worker = thread::spawn(move || {
        for i in 0..4 {
            let stream = accept(&listener);
            let mut reply = stream.try_clone().unwrap();
            let req = Http::read(stream);
            let mut mime = "application/json";
            let content = if i == 0 {
                json!({"data":[{"id":"demo","max_model_len":8000,"max_completion_tokens":3000}]})
                    .to_string()
            } else {
                let body = req.json();
                assert_eq!(body["max_tokens"], [0, 3000, 42, 1500][i]);
                if i == 2 {
                    assert_eq!(body["stream"], true);
                    mime = "text/event-stream";
                    "data: {\"choices\":[{\"delta\":{\"content\":\"부분 답변\"},\"finish_reason\":\"length\"}],\"usage\":{\"completion_tokens\":42}}\n\ndata: [DONE]\n\n".to_string()
                } else {
                    json!({"choices":[{"message":{"content":"앞부분"},"finish_reason":"length"}],"usage":{"completion_tokens":body["max_tokens"]}}).to_string()
                }
            };
            write!(reply,"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
        }
    });
    let ui = Ui::start(command, "local");
    let models = ui.get("/api/models").json();
    assert_eq!(
        models["limits"]["demo"],
        json!({"context":8000,"output":3000})
    );
    ui.post(
        "/api/chat",
        json!({"model":"demo","prompt":"안녕","history":[],"maxTokens":0}),
    )
    .assert_error(400);
    let partial = ui
        .post(
            "/api/chat",
            json!({"model":"demo","prompt":"안녕","history":[],"maxTokens":32768}),
        )
        .json();
    assert_eq!(partial["reply"], "앞부분");
    assert_eq!(partial["truncated"], true);
    assert_eq!(partial["maxTokens"], 3000);
    let response = ui.post(
        "/api/chat/stream",
        json!({"model":"demo","prompt":"안녕","history":[],"maxTokens":42}),
    );
    let frames: Vec<Value> = response
        .text()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(frames[0]["delta"], "부분 답변");
    assert_eq!(
        frames.last().unwrap()["result"]["usage"]["completion_tokens"],
        42
    );
    let result = ui
        .post(
            "/api/agents",
            json!({"model":"demo","tasks":["테스트"],"maxTokens":1500}),
        )
        .json();
    assert_eq!(result["results"][0]["truncated"], true);
    assert_eq!(result["results"][0]["reply"], "앞부분");
    assert_eq!(ui.get("/api/agents").json()["states"][0], "truncated");
    worker.join().unwrap();
}

#[test]
fn work_uses_external_skill_mcp_and_synthesizes_in_order() {
    let dir = std::env::temp_dir().join(format!(
        "vibdle-config-{}-{}",
        std::process::id(),
        getrandom::u64().unwrap()
    ));
    let local = dir.join("local");
    std::fs::create_dir_all(local.join("skills/report")).unwrap();
    std::fs::write(
        local.join("skills/report/SKILL.md"),
        "---\nname: report\ndescription: weekly\n---\nINSTRUCTION_SENTINEL",
    )
    .unwrap();
    std::fs::write(local.join("mcp.json"),json!({"mcpServers":{"external":{"command":env!("CARGO_BIN_EXE_vibdle"),"args":["mcp-stats"],"allowedTools":["summary"]}}}).to_string()).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut command = cli();
    command.env("VIBDLE_CONFIG_DIR", &dir).env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let ui = Ui::start(command, "local");
    let info = ui.get("/api/extensions").json();
    assert_eq!(info["warnings"], json!([]));
    assert_eq!(info["tools"].as_array().unwrap().len(), 2);
    assert!(!info.to_string().contains("INSTRUCTION_SENTINEL"));
    let service = thread::spawn(move || {
        serve_catalog(&listener);
        for step in 0..9 {
            let stream = accept(&listener);
            let mut out = stream.try_clone().unwrap();
            let body = Http::read(stream).json();
            let messages = body["messages"].as_array().unwrap();
            let guide = messages[0]["content"].as_str().unwrap();
            let last = messages.last().unwrap()["content"].as_str().unwrap();
            let text=match step{
                0=>{
                    assert!(guide.contains("external.summary") && guide.contains("report") && !guide.contains("INSTRUCTION_SENTINEL"));
                    json!({"tasks":[{"task":"계산","tool":"external.summary","arguments":{"values":[1,3,5]},"skill":"report"},{"task":"두번째"},{"task":"세번째"},{"task":"네번째"}]}).to_string()
                }
                1..=4=>{
                    let job:Value=serde_json::from_str(last).unwrap();
                    if job["task"]=="계산"{
                        assert_eq!(job["mcp"]["result"]["mean"],3.0);
                        assert!(guide.contains("INSTRUCTION_SENTINEL"));
                    }
                    if job["task"]=="두번째"{write!(out,"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();continue;}
                    format!("결과-{}",job["task"].as_str().unwrap())
                }
                5=>{
                    let input:Value=serde_json::from_str(last).unwrap();
                    assert!(guide.contains("INSTRUCTION_SENTINEL"));
                    assert_eq!(input["results"][0]["reply"],"결과-계산");
                    assert!(input["results"][1]["error"].is_string());
                    assert_eq!(input["results"][3]["reply"],"결과-네번째");
                    "평균 3, 두번째 작업 실패".into()
                }
                6=>json!({"tasks":[{"task":"거부","tool":"external.shell","arguments":{}}]}).to_string(),
                7=>json!({"tasks":[{"task":"거부","tool":"external.summary","arguments":{"values":["bad"]}}]}).to_string(),
                _=>"간단한 답변".into()
            };
            let content=json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}],"usage":{"completion_tokens":12}}).to_string();
            write!(out,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
        }
    });
    let run = |prompt: &str| {
        ui.post(
            "/api/work",
            json!({"model":"demo","prompt":prompt,"history":[]}),
        )
        .text()
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap())
        .collect::<Vec<_>>()
    };
    let frames = run("$report @external.summary 1 3 5");
    let last = &frames.last().unwrap()["result"];
    assert_eq!(last["reply"], "평균 3, 두번째 작업 실패", "{frames:?}");
    assert_eq!(last["calls"].as_array().unwrap().len(), 5);
    assert!(
        frames
            .iter()
            .any(|v| v["output"]["mcp"]["result"]["sum"] == 9.0)
    );
    assert_eq!(
        ui.get("/api/agents").json()["states"],
        json!(["done", "error", "done", "done"])
    );
    for prompt in ["unknown", "invalid"] {
        assert!(run(prompt).last().unwrap()["error"].is_string());
    }
    assert_eq!(
        run("인사").last().unwrap()["result"]["reply"],
        "간단한 답변"
    );
    service.join().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn modes_apply_core_before_planning_and_recheck_only_once() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut command = cli();
    let folder = std::env::temp_dir().join(format!("vibdle-deep-{}", getrandom::u64().unwrap()));
    command.env("VIBDLE_CONFIG_DIR", folder).env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let ui = Ui::start(command, "local");
    assert_eq!(
        ui.get("/api/extensions").json()["defaultSkill"]["id"],
        "vibdle-core"
    );
    let service = thread::spawn(move || {
        serve_catalog(&listener);
        for step in 0..17 {
            let stream = accept(&listener);
            let mut out = stream.try_clone().unwrap();
            let body = Http::read(stream).json();
            let m = body["messages"].as_array().unwrap();
            assert_eq!(body["model"], "q");
            assert_eq!(body["stream"], false);
            assert!(body.get("tools").is_none());
            let guide = m[0]["content"].as_str().unwrap();
            let last = m.last().unwrap()["content"].as_str().unwrap();
            if step > 0 {
                assert!(guide.contains("Vibdle 기본 원칙"));
            }
            let text = match step {
                0 => {
                    assert_eq!(m.len(), 2);
                    assert!(guide.contains("Korean (Hangul)"));
                    "기본 응답".into()
                }
                1 => {
                    assert!(guide.contains("Vibdle 메인 에이전트"));
                    "간단한 답변".into()
                }
                2 => {
                    assert!(guide.contains("stats.summary"));
                    json!({"review":true,"reason":"계산 대조","tasks":[{"task":"합계","scope":"첫날과 둘째 날","criteria":"원자료와 대조","tool":"stats.summary","arguments":{"values":[2,4]}}]}).to_string()
                }
                3 => {
                    let input: Value = serde_json::from_str(last).unwrap();
                    assert_eq!(input["criteria"], "원자료와 대조");
                    assert_eq!(input["mcp"]["result"]["sum"], 6.0);
                    json!({"status":"PASS","reply":"합계 6","evidence":"2+4=6"}).to_string()
                }
                4 => {
                    assert!(last.contains("2+4=6"));
                    "합계 7".into()
                }
                5 | 11 | 13 => {
                    assert!(guide.contains("Vibdle 독립 검토자"));
                    json!({"status":"ISSUES","finding":"잘못된 합계","source":"draft","quote":"합계 7"}).to_string()
                }
                6 | 12 => {
                    assert!(guide.contains("Vibdle 수정 담당"));
                    assert!(last.contains("잘못된 합계"));
                    if step == 6 {
                        "합계 6".into()
                    } else {
                        "합계 7".into()
                    }
                }
                7 => {
                    assert!(guide.contains("Vibdle 독립 검토자"));
                    assert!(!last.contains("잘못된 합계") && last.contains("합계 6"));
                    json!({"status":"PASS","finding":"합계 대조","source":"mcp:1","quote":"\"sum\":6"}).to_string()
                }
                8 | 10 | 14 | 16 => "합계 7".into(),
                9 => {
                    json!({"status":"PASS","finding":"맞음","source":"request","quote":"없는 출처"})
                        .to_string()
                }
                15 => "확인했습니다".into(),
                _ => unreachable!(),
            };
            let finish = if step == 16 { "length" } else { "stop" };
            let content=json!({"choices":[{"message":{"content":text},"finish_reason":finish}],"usage":{"completion_tokens":5}}).to_string();
            write!(out,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
        }
    });
    let request = json!({"model":"q","history":[],"prompt":"2와 4의 합계 검증"});
    assert_eq!(
        ui.post("/api/chat", request.clone()).json()["reply"],
        "기본 응답"
    );
    let execute = |path: &str| {
        let response = ui.post(path, request.clone());
        let frames = response
            .text()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert!(frames.last().unwrap().get("result").is_some(), "{frames:?}");
        frames
    };
    let direct = execute("/api/work");
    assert_eq!(direct.last().unwrap()["result"]["reply"], "간단한 답변");
    let frames = execute("/api/work/stream");
    assert!(frames.iter().any(|f| f["reason"] == "계산 대조"));
    assert_eq!(frames.iter().filter(|f| f["reviewing"] == true).count(), 3);
    assert!(!frames.iter().any(|f| f.get("delta").is_some()));
    let result = &frames.last().unwrap()["result"];
    assert_eq!(result["reviews"][0]["review"]["status"], "ISSUES");
    assert_eq!(result["reviews"][1]["review"]["status"], "PASS");
    assert_eq!(result["calls"].as_array().unwrap().len(), 6);
    assert_eq!(result["reply"], "합계 6");
    for (path, status, len) in [
        ("/api/deep", "BLOCKED", 2),
        ("/api/deep/stream", "ISSUES", 4),
        ("/api/deep", "BLOCKED", 2),
        ("/api/deep", "BLOCKED", 1),
    ] {
        let frames = execute(path);
        let r = &frames.last().unwrap()["result"];
        assert_eq!(r["reply"], "합계 7");
        assert_eq!(
            r["reviews"].as_array().unwrap().last().unwrap()["review"]["status"],
            status
        );
        assert_eq!(r["calls"].as_array().unwrap().len(), len);
    }
    service.join().unwrap();
}

#[test]
fn language_policy_guards_stream_repairs_once_and_keeps_tool_inputs_intact() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut command = cli();
    command
        .env(
            "VIBDLE_CONFIG_DIR",
            std::env::temp_dir().join(format!("vibdle-lang-{}", getrandom::u64().unwrap())),
        )
        .env(
            "VIBDLE_LOCAL_BASE_URL",
            format!("http://{}/v1", listener.local_addr().unwrap()),
        );
    let ui = Ui::start(command, "local");
    let service = thread::spawn(move || {
        serve_catalog(&listener);
        for step in 0..11 {
            let stream = accept(&listener);
            let mut out = stream.try_clone().unwrap();
            let body = Http::read(stream).json();
            let messages = body["messages"].as_array().unwrap();
            let system = messages[0]["content"].as_str().unwrap();
            if step == 3 {
                assert!(system.contains("policy: English only"));
            } else if step == 4 {
                assert!(system.contains("Mandarin and English"));
            } else {
                assert!(system.contains("Korean (Hangul)"), "step {step}: {system}");
            }
            if step == 0 {
                assert_eq!(body["stream"], true);
                let content = "data: {\"choices\":[{\"delta\":{\"content\":\"합계 30\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\" 件 最终\"},\"finish_reason\":\"stop\"}],\"usage\":{\"completion_tokens\":6}}\n\ndata: [DONE]\n\n";
                write!(out,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
                continue;
            }
            let text=match step{
                1=>{assert!(system.contains("Edit only"));assert_eq!(messages.len(),2);assert!(body.get("tools").is_none());"최종 합계 30개".to_owned()}
                2=>"중간 漢字 제거".into(),
                3=>"English only".into(),
                4=>"中文".into(),
                5=>json!({"reason":"確認","tasks":[{"task":"计算","criteria":"計算","tool":"stats.summary","arguments":{"values":[10,20]}}]}).to_string(),
                6=>{let input:Value=serde_json::from_str(messages[1]["content"].as_str().unwrap()).unwrap();
                    assert_eq!(input["task"],"计算");
                    assert_eq!(input["mcp"]["result"]["sum"],30.0);
                    json!({"status":"PASS","evidence":"計算","reply":"合計 30"}).to_string()}
                7=>"총계 30개".into(),
                8=>json!({"status":"PASS","source":"mcp:1","quote":"\"sum\":30","finding":"확인 完了"}).to_string(),
                9=>"수량 1 件".into(),
                10=>"수량 999개".into(),
                _=>unreachable!()
            };
            let content = json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}]})
                .to_string();
            write!(out,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
        }
    });
    let ask = |path: &str, prompt: &str, language: Value| {
        ui.post(
            path,
            json!({"model":"q","history":[],"prompt":prompt,"language":language}),
        )
    };
    let response = ask("/api/chat/stream", "합계 알려줘", json!({}));
    assert!(!response.text().contains(['件', '最', '终']));
    let last: Value = serde_json::from_str(response.text().lines().last().unwrap()).unwrap();
    assert_eq!(last["result"]["reply"], "최종 합계 30개");
    assert_eq!(last["result"]["calls"].as_array().unwrap().len(), 2);
    let fixed = ask("/api/chat", "中文", json!({"fixed":true,"skipRepair":true})).json();
    assert_eq!(fixed["reply"], "중간 [filtered] 제거");
    assert_eq!(
        ask("/api/chat", "Hello!", json!({})).json()["reply"],
        "English only"
    );
    assert_eq!(ask("/api/chat", "中文", json!({})).json()["reply"], "中文");
    let response = ask("/api/deep", "수량 계산해줘", json!({}));
    assert!(
        !response
            .text()
            .contains(['確', '認', '计', '算', '計', '合', '完', '了'])
    );
    assert!(response.text().contains("총계 30개"));
    let response = ui
        .post("/api/agents", json!({"model":"q","tasks":["첫번째"]}))
        .json();
    assert_eq!(response["results"][0]["reply"], "수량 1 [filtered]");
    service.join().unwrap();
}

#[test]
fn diagnostics_isolate_extensions_limit_requests_and_recommend_by_results() {
    let root = std::env::temp_dir().join(format!("vibdle-diagnose-{}", getrandom::u64().unwrap()));
    let dir = root.join("local/skills/private");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("SKILL.md"),
        "---\nname: private\ndescription: PRIVATE_DESC\n---\nPRIVATE_CONTENT",
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}/v1", listener.local_addr().unwrap());
    let mut command = cli();
    command.env("VIBDLE_LOCAL_API_KEY", "DUMMY_TOKEN_123");
    // This test asserts that all three worker permits are available. Give
    // its child a separate lock directory from other concurrently running UIs.
    command
        .env("TMPDIR", &root)
        .env("TMP", &root)
        .env("TEMP", &root);
    command.env("VIBDLE_CONFIG_DIR", &root).env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let mock = thread::spawn(move || {
        for (model, count) in [("good", 5), ("partial", 4), ("down", 1)] {
            for i in 0..=count {
                let stream = accept(&listener);
                let mut reply = stream.try_clone().unwrap();
                let req = Http::read(stream);
                let mut status = "200 OK";
                let response=if i==0 {
                    assert!(req.line.starts_with("GET /v1/models "));
                    json!({"data":[{"id":"good","max_model_len":12000,"max_output_tokens":3000},{"id":"partial"}]})
                }else{
                    let body=req.json();
                    assert_eq!(body["model"],model);
                    assert!(!req.text().contains("PRIVATE"));
                    assert_eq!(body["max_tokens"],2048);
                    if model=="down" {
                        status="401 Unauthorized";
                        json!({"error":"SECRET_RAW_ERROR"})
                    } else {
                        let good=model=="good";
                        let msg=match i {
                            1 if good=>json!({"content":json!({"tasks":[{"task":"A"},{"task":"B"}]}).to_string()}),
                            1=>json!({"content":"잘못된 계획"}),
                            2=>json!({"content":json!({"status":"PASS","reply":if good {"합계는 12개입니다."} else {"합계는 12個입니다."},"evidence":"7+5=12"}).to_string()}),
                            3=>json!({"content":if good {"합계는 42개입니다."} else {"합계는 43개입니다."}}),
                            4 if good=>json!({"role":"assistant","tool_calls":[{"id":"x","type":"function","function":{"name":"lookup_test_code","arguments":"{}"}}]}),
                            4=>json!({"content":"fake_tool_call"}),
                            5=>json!({"content":body["messages"][2]["content"]}),
                            _=>unreachable!()
                        };
                        let mut res=json!({"choices":[{"message":msg,"finish_reason":if i==4 && good {"tool_calls"} else {"stop"}}]});
                        if good {res["usage"]=json!({"completion_tokens":10});}
                        res
                    }
                }.to_string();
                write!(reply,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
            }
        }
    });
    let ui = Ui::start(command, "local");
    let check = |model: &str| ui.post("/api/diagnose", json!({"model":model})).json();
    let good = check("good");
    assert_eq!(good["checks"].as_array().unwrap().len(), 11);
    assert_eq!(good["calls"], 5);
    assert_eq!(good["recommendation"]["mode"], "work", "{good}");
    assert_eq!(good["recommendation"]["maxTokens"], 3000);
    assert_eq!(good["recommendation"]["skipRepair"], false);
    assert!(good["tokensPerSecond"].as_f64().unwrap() > 0.);
    assert!(!good.to_string().contains("PRIVATE"));
    assert!(good.to_string().contains("3/3개"));
    std::fs::write(dir.join("SKILL.md"), "invalid").unwrap();
    let partial = check("partial");
    assert_eq!(partial["calls"], 4);
    assert_eq!(partial["recommendation"]["mode"], "chat");
    assert_eq!(partial["recommendation"]["maxTokens"], 8192);
    assert_eq!(partial["recommendation"]["skipRepair"], true);
    assert!(partial["tokensPerSecond"].is_null());
    for (id, state) in [
        ("skills", "warn"),
        ("korean", "warn"),
        ("repair", "warn"),
        ("plan", "fail"),
        ("tool", "fail"),
        ("limits", "unknown"),
    ] {
        assert!(
            partial["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == id && r["state"] == state),
            "{partial}"
        );
    }
    let down = check("down");
    assert_eq!(down["calls"], 1);
    assert!(down["recommendation"].is_null());
    assert!(!down.to_string().contains("SECRET_RAW_ERROR"));
    mock.join().unwrap();
    assert!(good["diagnosedAt"].is_u64());
    let prefs = sample_harness();
    ui.post(
        "/api/harness",
        json!({"action":"save","model":"good","settings":prefs}),
    )
    .assert_success();
    drop(ui);
    let mut cmd = cli();
    cmd.env("VIBDLE_CONFIG_DIR", &root)
        .env("VIBDLE_LOCAL_BASE_URL", &address);
    // No model server is running. Restoration must be a local read only.
    let reopened = Ui::start(cmd, "local");
    let read = |id: &str| {
        reopened
            .post("/api/harness", json!({"action":"read","model":id}))
            .json()
    };
    let restored = read("good");
    assert_eq!(restored["report"]["checks"], good["checks"]);
    assert_eq!(restored["report"]["diagnosedAt"], good["diagnosedAt"]);
    assert_eq!(restored["settings"], prefs);
    assert_eq!(read("partial"), json!({"settings":null,"report":partial}));
    assert_eq!(read("new"), json!({"settings":null,"report":null}));
    let data = std::fs::read_to_string(root.join("local/model-state-v1.json")).unwrap();
    for secret in [
        "DUMMY_TOKEN_123",
        "SECRET_RAW_ERROR",
        "PRIVATE_CONTENT",
        "PRIVATE_DESC",
        "keyRevision",
    ] {
        assert!(!data.contains(secret));
    }
    reopened
        .post("/api/harness", json!({"action":"reset","model":"good"}))
        .assert_success();
    let reset = read("good");
    assert!(reset["settings"].is_null());
    assert_eq!(reset["report"], restored["report"]);
    reopened
        .post(
            "/api/harness",
            json!({"action":"save","model":"good","settings":prefs}),
        )
        .assert_success();
    reopened
        .post(
            "/api/harness",
            json!({"action":"clearReport","model":"good"}),
        )
        .assert_success();
    assert_eq!(read("good"), json!({"settings":prefs,"report":null}));
    drop(reopened);
    std::fs::remove_dir_all(root).unwrap();
}

fn sample_harness() -> Value {
    json!({"mode":"deep","preferences":{"maxTokens":1729,"auto":true,"stream":false},
        "language":{"fixed":true,"skipRepair":true}})
}

#[test]
fn model_records_are_scoped_validated_and_atomically_updated() {
    let root = std::env::temp_dir().join(format!("vibdle-state-{}", getrandom::u64().unwrap()));
    let launch = |profile: &str, port: u16| {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &root).env(
            "VIBDLE_LOCAL_BASE_URL",
            format!("http://127.0.0.1:{port}/v1"),
        );
        Ui::start(cmd, profile)
    };
    let first = launch("local", 1);
    let second = launch("local", 1);
    let model = "company/../test-model";
    let save = |model: &str, prefs: Value| json!({"action":"save","model":model,"settings":prefs});
    let read = |id: &str| json!({"action":"read","model":id});
    let endpoint = "/api/harness";
    thread::scope(|s| {
        s.spawn(|| {
            first
                .post(endpoint, save(model, sample_harness()))
                .assert_success()
        });
        s.spawn(|| {
            second
                .post(endpoint, save("other", sample_harness()))
                .assert_success()
        });
    });
    assert_eq!(
        first.post(endpoint, read("other")).json()["settings"],
        sample_harness()
    );
    for (key, val) in [
        ("/mode", json!("broken")),
        ("/preferences/maxTokens", json!(0)),
        ("/preferences/maxTokens", json!(1048577)),
        ("/language/fixed", json!(1)),
    ] {
        let mut prefs = sample_harness();
        *prefs.pointer_mut(key).unwrap() = val;
        first.post(endpoint, save(model, prefs)).assert_error(400);
    }
    first.post(endpoint,json!({"action":"save","model":model,"settings":sample_harness(),"report":{"fake":true}})).assert_error(400);
    assert_eq!(
        second.post(endpoint, read(model)).json()["settings"],
        sample_harness()
    );
    let empty = json!({"settings":null,"report":null});
    assert_eq!(launch("local", 2).post(endpoint, read(model)).json(), empty);
    #[cfg(feature = "cloud")]
    {
        let home = launch("openrouter", 1);
        assert_eq!(home.post(endpoint, read(model)).json(), empty);
        home.post("/api/key", json!({"key":"sk-or-v1-not-real"}))
            .assert_success();
        home.post(endpoint, save(model, sample_harness()))
            .assert_success();
        drop(home);
        let restarted = launch("openrouter", 1);
        assert_eq!(
            restarted.post(endpoint, read(model)).json()["settings"],
            sample_harness()
        );
        assert!(
            !std::fs::read_to_string(root.join("openrouter/model-state-v1.json"))
                .unwrap()
                .contains("sk-or-v1-not-real")
        );
    }
    let archive = root.join("local/model-state-v1.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&archive).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    std::fs::write(&archive, "broken").unwrap();
    first.post(endpoint, read(model)).assert_error(500);
    first
        .post(endpoint, save(model, sample_harness()))
        .assert_error(500);
    assert_eq!(std::fs::read_to_string(archive).unwrap(), "broken");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn pool_chooses_lowest_queue_filters_by_model_and_backs_off_without_replay() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let root = std::env::temp_dir().join(format!("vibdle-router-{}", getrandom::u64().unwrap()));
    let done = Arc::new(AtomicBool::new(false));
    let overloaded = Arc::new(AtomicBool::new(false));
    let calls = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    let mut servers = vec![];
    let mut handles = vec![];
    for i in 0..2 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut spec = json!({"name":(["vllm","sglang"][i]),"url":format!("http://{}/v1",listener.local_addr().unwrap()),"model":(["a","b"][i])});
        if i == 1 {
            spec["key"] = json!("only-for-b");
        }
        servers.push(spec);
        let done = done.clone();
        let overloaded = overloaded.clone();
        let calls = calls.clone();
        handles.push(thread::spawn(move || {
            let deadline = Instant::now() + TIMEOUT;
            while !done.load(Ordering::SeqCst) && Instant::now() < deadline {
                let Ok((stream, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                };
                configure(&stream);
                let mut response = stream.try_clone().unwrap();
                let request = Http::read(stream);
                let auth = request.headers.get("authorization").map(String::as_str);
                assert_eq!(
                    auth,
                    if i == 1 {
                        Some("Bearer only-for-b")
                    } else {
                        None
                    }
                );
                let mut status = "200 OK";
                let body = if request.line.starts_with("GET /v1/models ") {
                    json!({"data":[{"id":"shared","max_model_len":16384},{"id":(["a","b"][i])}]})
                        .to_string()
                } else if request.line.starts_with("GET /metrics ") {
                    if i == 0 {
                        "vllm:num_requests_waiting 3\nvllm:num_requests_running 1"
                    } else {
                        "sglang:num_queue_reqs 0\nsglang:num_running_reqs 5"
                    }
                    .to_string()
                } else {
                    assert!(request.line.starts_with("POST /v1/chat/completions "));
                    calls[i].fetch_add(1, Ordering::SeqCst);
                    let model = request.json()["model"].clone();
                    assert!(model == "shared" || model == ["a", "b"][i]);
                    if overloaded.load(Ordering::SeqCst) && i == 1 {
                        status = "503 Service Unavailable";
                    }
                    json!({"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]})
                        .to_string()
                };
                write!(
                    response,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        }));
    }
    let start = || {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &root)
            .env("VIBDLE_LOCAL_API_KEY", "original-server-only");
        Ui::start(cmd, "local")
    };
    let ui = start();
    let path = "/api/servers";
    ui.post(
        path,
        json!({"servers":[{"name":"external","url":"https://8.8.8.8/v1"}]}),
    )
    .assert_error(400);
    ui.post(path, json!({"servers":[servers[0],servers[0]]}))
        .assert_error(400);
    let file = root.join("local/servers-v1.json");
    let dry = ui.post(path, json!({"test":true,"servers":servers}));
    assert!(!file.exists());
    assert_eq!(dry.json()["servers"][1]["load"]["running"], 5);
    let saved = ui.post(path, json!({"servers":servers}));
    saved.assert_success();
    let revision = saved.json()["keyRevision"].clone();
    let load = ui.get("/api/load");
    load.assert_success();
    assert!(!load.text().contains("only-for-b"));
    assert!(!load.text().contains("http://"));
    assert_eq!(
        load.json()["servers"][0]["load"],
        json!({"running":1,"waiting":3})
    );
    assert_eq!(
        load.json()["servers"][1]["load"],
        json!({"running":5,"waiting":0})
    );
    assert!(!saved.text().contains("only-for-b"));
    assert!(
        !std::fs::read_to_string(file)
            .unwrap()
            .contains("only-for-b")
    );
    assert_eq!(
        ui.get("/api/models").json()["models"],
        json!(["@vibdle-auto", "a", "b", "shared"])
    );
    let ask = |model: &str| {
        ui.post(
            "/api/chat",
            json!({"model":model,"prompt":"hello","history":[],"keyRevision":revision}),
        )
    };
    assert_eq!(ask("@vibdle-auto").json()["route"]["model"], "b");
    assert_eq!(ask("a").json()["route"]["server"], "vllm");
    assert_eq!(ask("shared").json()["route"]["server"], "sglang");
    ask("missing").assert_error(502);
    overloaded.store(true, Ordering::SeqCst);
    ask("shared").assert_error(502);
    assert_eq!(ui.get("/api/load").json()["servers"][1]["cooldown"], true);
    assert_eq!(calls[0].load(Ordering::SeqCst), 1);
    assert_eq!(calls[1].load(Ordering::SeqCst), 3);
    assert_eq!(ask("shared").json()["route"]["server"], "vllm");
    drop(ui);
    let restarted = start();
    let status = restarted.get(path).json();
    assert_eq!(status["servers"][0]["online"], true);
    assert_eq!(status["servers"][1]["online"], false);
    assert_eq!(
        restarted
            .post(
                "/api/chat",
                json!({"model":"@vibdle-auto","prompt":"hello","history":[]})
            )
            .json()["route"]["model"],
        "a"
    );
    done.store(true, Ordering::SeqCst);
    for handle in handles {
        handle.join().unwrap();
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn auto_dispatch_resolves_each_harness_after_reserving_the_server() {
    let root = std::env::temp_dir().join(format!("vibdle-auto-{}", getrandom::u64().unwrap()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, calls) = mpsc::channel();
    let (stop, done) = mpsc::channel();
    let mock = thread::spawn(move || {
        let deadline = Instant::now() + TIMEOUT;
        while done.try_recv().is_err() && Instant::now() < deadline {
            let Ok((stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            configure(&stream);
            let mut response = stream.try_clone().unwrap();
            let req = Http::read(stream);
            let id = if req.line.contains(" /a/") { "a" } else { "b" };
            let body = if req.line.contains("/models ") {
                json!({"data":[{"id":id}]}).to_string()
            } else if req.line.contains("/metrics ") {
                "vllm:num_requests_waiting 0\nvllm:num_requests_running 0".into()
            } else {
                let body = req.json();
                assert_eq!(body["model"], id);
                let guide = body["messages"][0]["content"].as_str().unwrap();
                let text = if guide.contains("Vibdle 메인 에이전트. 현재") {
                    json!({"tasks":[{"task":"Check the report"}]}).to_string()
                } else if guide.contains("Vibdle 서브 에이전트") {
                    json!({"status":"PASS","reply":"Checked","evidence":"Report"}).to_string()
                } else {
                    "Done".to_string()
                };
                tx.send(body).unwrap();
                json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}]}).to_string()
            };
            write!(
                response,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let start = || {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &root);
        Ui::start(cmd, "local")
    };
    let ui = start();
    ui.post(
        "/api/servers",
        json!({"servers":[
            {"name":"A","url":format!("http://{addr}/a/v1")},
            {"name":"B","url":format!("http://{addr}/b/v1")}
        ]}),
    )
    .assert_success();
    let save = |ui: &Ui, id: &str, mode: &str, budget: u32, stream: bool| {
        let revision = ui.get("/api/status").json()["keyRevision"].clone();
        ui.post(
            "/api/harness",
            json!({"action":"save","model":id,"keyRevision":revision,"settings":{
                "mode":mode,"preferences":{"maxTokens":budget,"stream":stream,"auto":true},
                "language":{"fixed":true,"skipRepair":true}
            }}),
        )
        .assert_success();
    };
    save(&ui, "a", "work", 2222, false);
    save(&ui, "b", "chat", 3333, true);
    drop(ui);
    let ui = start();
    let run = |path: &str, stream: bool| {
        let res = ui.post(
            path,
            json!({"model":"@vibdle-auto","prompt":"Please analyze this report in English.",
            "history":[],"maxTokens":999,"streamPreference":stream,"autoContinue":false,
            "language":{"fixed":false,"skipRepair":false}}),
        );
        res.assert_success();
        let frames: Vec<Value> = res
            .text()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(
            frames[0]["route"],
            frames.last().unwrap()["result"]["route"],
            "{frames:?}"
        );
        frames
    };
    // Equal loads pick A first. Its reservation sends the delegated job to B.
    for (source, budget) in [("model", 3333), ("common", 999)] {
        let frames = run("/api/chat/stream", true);
        let main = &frames[0]["route"];
        assert_eq!(main["model"], "a");
        assert_eq!(main["harness"]["settings"]["mode"], "work");
        let started = frames.iter().find(|f| f["state"] == "running").unwrap();
        assert_eq!(started["assignment"], json!({"server":"B","model":"b"}));
        assert_eq!(started["index"], 0);
        assert!(
            frames
                .iter()
                .take_while(|f| f.get("output").is_none())
                .any(|f| f == started)
        );
        let worker = frames.iter().find_map(|f| f.get("output")).unwrap();
        assert_eq!(worker["route"]["model"], "b");
        assert_eq!(worker["route"]["harness"]["source"], source);
        assert_eq!(worker["maxTokens"], budget);
        let trace: Vec<_> = calls.try_iter().collect();
        assert_eq!(trace.len(), 3, "{trace:?}");
        for (call, (model, limit)) in trace.iter().zip([("a", 2222), ("b", budget), ("a", 2222)]) {
            assert_eq!(call["model"], model);
            assert_eq!(call["max_tokens"], limit);
            assert_eq!(call["stream"], false);
            let guide = call["messages"][0]["content"].as_str().unwrap();
            assert_eq!(
                guide.contains("Korean (Hangul)"),
                model == "a" || source == "model"
            );
        }
        ui.post("/api/harness", json!({"action":"reset","model":"b"}))
            .assert_success();
    }
    let batch = ui.post(
        "/api/agents",
        json!({"model":"@vibdle-auto","tasks":["One","Two"],"maxTokens":777}),
    );
    batch.assert_success();
    let batch = batch.json();
    let results = batch["results"].as_array().unwrap();
    for (i, result) in results.iter().enumerate() {
        assert_eq!(batch["routes"][i]["model"], result["route"]["model"]);
        assert_eq!(batch["routes"][i]["server"], result["route"]["server"]);
    }
    for (id, budget) in [("a", 2222), ("b", 777)] {
        let item = results.iter().find(|v| v["route"]["model"] == id).unwrap();
        assert_eq!(item["maxTokens"], budget);
        assert_eq!(item["route"]["harness"]["settings"]["mode"], "agents");
    }
    assert_eq!(calls.try_iter().count(), 2);
    save(&ui, "a", "chat", 4444, true);
    let frames = run("/api/work/stream", false);
    assert_eq!(frames[0]["route"]["harness"]["settings"]["mode"], "chat");
    let call = calls.try_recv().unwrap();
    assert_eq!(call["stream"], true);
    assert_eq!(call["max_tokens"], 4444);
    let fallback = run("/api/chat/stream", false);
    assert_eq!(fallback[0]["route"]["harness"]["source"], "common");
    let call = calls.try_recv().unwrap();
    assert_eq!(call["stream"], false);
    assert_eq!(call["max_tokens"], 999);
    // First use of a pool must diagnose the real main and delegated models,
    // pinned to their own servers, never the synthetic automatic option.
    ui.post("/api/harness", json!({"action":"reset","model":"a"}))
        .assert_success();
    ui.post("/api/optimization", json!({"enabled":true}))
        .assert_success();
    let frames = run("/api/work/stream", false);
    assert_eq!(frames[0]["route"]["model"], "a");
    let deadline = Instant::now() + TIMEOUT;
    while ui.get("/api/optimization").json()["pending"] != json!([]) {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    for (model, server) in [("a", "A"), ("b", "B")] {
        let state = ui
            .post("/api/harness", json!({"action":"read","model":model}))
            .json();
        assert_eq!(state["report"]["route"]["server"], server);
        assert_eq!(state["report"]["automatic"], true);
        assert_eq!(state["settings"]["preferences"]["maxTokens"], 8192);
    }
    assert!(
        !std::fs::read_to_string(root.join("local/model-state-v1.json"))
            .unwrap()
            .contains("@vibdle-auto")
    );
    let next = run("/api/work/stream", false);
    assert_eq!(next[0]["route"]["harness"]["source"], "model");
    assert_eq!(next[0]["route"]["harness"]["settings"]["mode"], "chat");
    stop.send(()).unwrap();
    mock.join().unwrap();
    drop(ui);
    std::fs::remove_dir_all(root).unwrap();
}

// All three deployments expose the same model ID. Only B explicitly supports
// images. The zero-queue deployments A and C would otherwise win on load.
fn with_local_pool(test: impl FnOnce(&Ui, &[Value; 3], &mpsc::Receiver<(String, Value)>)) {
    let root = std::env::temp_dir().join(format!("vibdle-pool-{}", getrandom::u64().unwrap()));
    std::fs::create_dir_all(&root).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let servers = ["A", "B", "C"]
        .map(|name| json!({"name":name,"url":format!("http://{address}/{name}/v1")}));
    let (tx, calls) = mpsc::channel();
    let (stop, done) = mpsc::channel();
    let mock = thread::spawn(move || {
        let deadline = Instant::now() + TIMEOUT;
        while done.try_recv().is_err() && Instant::now() < deadline {
            let Ok((stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            configure(&stream);
            let mut out = stream.try_clone().unwrap();
            let request = Http::read(stream);
            let server = request.line.split('/').nth(1).unwrap();
            let body = if request.line.contains("/models ") {
                let mut item = json!({"id":"shared", "max_model_len":8192});
                if server != "C" {
                    item["supports_vision"] = json!(server == "B");
                }
                json!({"data":[item]}).to_string()
            } else if request.line.contains("/metrics ") {
                let waiting = usize::from(server == "B");
                format!("vllm:num_requests_waiting {waiting}\nvllm:num_requests_running 0")
            } else {
                assert!(request.line.starts_with("POST "));
                tx.send((server.to_owned(), request.json())).unwrap();
                model_text("ok")
            };
            write!(
                out,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let mut command = cli();
    for key in ["VIBDLE_CONFIG_DIR", "TEMP", "TMP", "TMPDIR"] {
        command.env(key, &root);
    }
    command.env("VIBDLE_LOCAL_BASE_URL", servers[0]["url"].as_str().unwrap());
    let ui = Ui::start(command, "local");
    test(&ui, &servers, &calls);
    drop(ui);
    stop.send(()).unwrap();
    mock.join().unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn local_revision_binds_server_edits_and_requests_to_the_reviewed_destination() {
    with_local_pool(|ui, servers, calls| {
        let original = ui.get("/api/servers").json();
        assert_eq!(original["keyRevision"], 0);
        assert_eq!(original["servers"][0]["models"], json!(["shared"]));
        let legacy = json!({"model":"shared","prompt":"from old tab","history":[]});
        ui.post("/api/chat", legacy.clone()).assert_success();
        assert_eq!(calls.try_recv().unwrap().0, "A");
        let edit = json!({"servers":[servers[1],servers[2]],"keyRevision":0});
        let mut dry_run = edit.clone();
        dry_run["test"] = json!(true);
        assert_eq!(
            ui.post("/api/servers", dry_run.clone()).json()["keyRevision"],
            0
        );
        assert_eq!(ui.post("/api/servers", edit).json()["keyRevision"], 1);
        for path in ["/api/servers", "/api/status", "/api/models"] {
            assert_eq!(ui.get(path).json()["keyRevision"], 1);
        }
        ui.post("/api/servers", dry_run).assert_error(409);
        ui.post("/api/servers", json!({"servers":[servers[0]]}))
            .assert_error(409);
        ui.post("/api/servers", json!({"servers":[servers[0]],"test":true}))
            .assert_error(409);
        ui.post(
            "/api/servers",
            json!({"servers":[servers[0]],"keyRevision":0}),
        )
        .assert_error(409);
        assert_eq!(
            ui.get("/api/servers").json()["servers"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let mut request =
            json!({"model":"shared","prompt":"from old tab","history":[],"keyRevision":0});
        for path in [
            "/api/chat",
            "/api/chat/stream",
            "/api/work",
            "/api/deep/stream",
        ] {
            ui.post(path, request.clone()).assert_error(409);
            ui.post(path, legacy.clone()).assert_error(409);
        }
        for path in ["/api/diagnose", "/api/probe"] {
            ui.post(path, json!({"model":"shared","keyRevision":0}))
                .assert_error(409);
            ui.post(path, json!({"model":"shared"})).assert_error(409);
        }
        ui.post("/api/harness", json!({"model":"shared","action":"read"}))
            .assert_error(409);
        ui.post("/api/agents", json!({"model":"shared","tasks":["hello"]}))
            .assert_error(409);
        ui.post(
            "/api/harness",
            json!({"model":"shared","action":"reset","keyRevision":0}),
        )
        .assert_error(409);
        ui.post(
            "/api/agents",
            json!({"model":"shared","tasks":["hello"],"keyRevision":0}),
        )
        .assert_error(409);
        assert!(calls.try_recv().is_err());
        request["keyRevision"] = json!(1);
        ui.post("/api/chat", request).assert_success();
        assert_eq!(calls.try_recv().unwrap().0, "C");
        assert!(calls.try_recv().is_err());
    });
}

#[test]
fn vision_routing_filters_before_reserving_and_only_diagnoses_a_used_model() {
    with_local_pool(|ui, servers, calls| {
        let wait_idle = || {
            let deadline = Instant::now() + TIMEOUT;
            while ui.get("/api/optimization").json()["pending"] != json!([]) {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            }
        };
        ui.post("/api/optimization", json!({"enabled":true}))
            .assert_success();
        let image = json!({"model":"@vibdle-auto","prompt":"describe","history":[],"pinMode":true,"keyRevision":1,"image":"data:image/jpeg;base64,/9j/2Q=="});
        ui.post("/api/servers", json!({"servers":[servers[0]]}))
            .assert_success();
        ui.post("/api/chat", image.clone()).assert_error(400);
        // This request can reserve a server but cannot fit in its context.
        ui.post(
            "/api/chat",
            json!({"model":"shared","history":[],"keyRevision":1,"prompt":"x".repeat(30000)}),
        )
        .assert_error(502);
        wait_idle();
        assert!(calls.try_recv().is_err());
        ui.post("/api/servers", json!({"servers":servers,"keyRevision":1}))
            .assert_success();
        for model in ["@vibdle-auto", "shared"] {
            let mut request = image.clone();
            request["model"] = json!(model);
            request["keyRevision"] = json!(2);
            let result = ui.post("/api/chat", request);
            result.assert_success();
            assert_eq!(result.json()["route"]["server"], "B");
            let (server, body) = calls.try_recv().unwrap();
            assert_eq!(server, "B");
            assert_eq!(
                body["messages"].as_array().unwrap().last().unwrap()["content"][1]["type"],
                "image_url"
            );
            wait_idle();
            let diagnostics: Vec<_> = calls.try_iter().collect();
            assert_eq!(diagnostics.is_empty(), model == "shared");
            assert!(diagnostics.iter().all(|(server, _)| server == "B"));
        }
    });
}

#[test]
fn first_use_runs_in_background_once_and_respects_manual_edits() {
    let root =
        std::env::temp_dir().join(format!("vibdle-auto-setup-{}", getrandom::u64().unwrap()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}/v1", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let (stop, done) = mpsc::channel();
    let (started, wait) = mpsc::channel();
    let (release, paused) = mpsc::channel();
    let mock = thread::spawn(move || {
        let deadline = Instant::now() + TIMEOUT;
        let mut tests = 0;
        let mut prompts = 0;
        let mut listings = 0;
        while done.try_recv().is_err() && Instant::now() < deadline {
            let Ok((stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            configure(&stream);
            let mut reply = stream.try_clone().unwrap();
            let req = Http::read(stream);
            let mut status = "200 OK";
            let data=if req.line.starts_with("GET /v1/models ") {
                listings+=1;
                // Each of the two UI sessions fetches one foreground catalog.
                // The other GETs are background diagnoses and may block.
                if !matches!(listings, 1 | 3) {
                    tests+=1;
                    started.send(tests).unwrap();
                    paused.recv_timeout(TIMEOUT).unwrap();
                }
                json!({"data":[{"id":"demo","max_model_len":12000,"max_output_tokens":3021},{"id":"edit"},{"id":"failed"}]})
            } else {
                assert!(req.line.starts_with("POST /v1/chat/completions "));
                let b=req.json();
                let prompt=b["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap_or_default();
                let text=if prompt=="PRIVATE" {
                    prompts+=1;
                    if b["model"]=="demo" {
                        assert_eq!(b["max_tokens"],if prompts<=4 { 700 } else {3021});
                    }
                    "Finished"
                } else {
                    assert!(!req.text().contains("PRIVATE"));
                    if b["model"]=="failed" {status="401 Unauthorized";}
                    "No structured output"
                };
                json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}]})
            }.to_string();
            write!(reply,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).unwrap();
        }
        tests
    });
    let start = |profile: &str| {
        let mut cmd = cli();
        cmd.env_remove("VIBDLE_AUTO_DIAGNOSE")
            .env("VIBDLE_CONFIG_DIR", &root)
            .env("VIBDLE_LOCAL_BASE_URL", &address);
        Ui::start(cmd, profile)
    };
    let path = "/api/optimization";
    let ui = start("local");
    assert_eq!(ui.get(path).json(), json!({"enabled":true,"pending":[]}));
    let batch=ui.post("/api/agents",json!({"tasks":["PRIVATE","PRIVATE","PRIVATE","PRIVATE"],"model":"demo","maxTokens":700,"streamPreference":false,"autoContinue":true,"language":{"fixed":true}}));
    batch.assert_success();
    assert_eq!(wait.recv_timeout(TIMEOUT).unwrap(), 1);
    assert_eq!(ui.get(path).json()["pending"], json!(["demo"]));
    let finish = |ui: &Ui, id: &str| {
        release.send(()).unwrap();
        let deadline = Instant::now() + TIMEOUT;
        while ui.get(path).json()["pending"] != json!([]) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        ui.post("/api/harness", json!({"action":"read","model":id}))
            .json()
    };
    let state = finish(&ui, "demo");
    assert_eq!(state["report"]["automatic"], true);
    assert_eq!(state["report"]["calls"], 4);
    assert_eq!(
        state["settings"],
        json!({"mode":"chat","preferences":{"maxTokens":3021,"stream":false,"auto":true},"language":{"fixed":true,"skipRepair":true}})
    );
    drop(ui);
    let ui = start("local");
    let chat = |id: &str| {
        ui.post(
            "/api/chat",
            json!({"model":id,"prompt":"PRIVATE","history":[],"maxTokens":700}),
        )
    };
    assert_eq!(chat("demo").json()["maxTokens"], 3021);
    assert_eq!(ui.get(path).json()["pending"], json!([]));
    chat("edit").assert_success();
    assert_eq!(wait.recv_timeout(TIMEOUT).unwrap(), 2);
    ui.post(
        "/api/harness",
        json!({"action":"save","model":"edit","settings":sample_harness()}),
    )
    .assert_success();
    assert_eq!(finish(&ui, "edit")["settings"], sample_harness());
    chat("failed").assert_success();
    assert_eq!(wait.recv_timeout(TIMEOUT).unwrap(), 3);
    let failed = finish(&ui, "failed");
    assert_eq!(failed["report"]["calls"], 1);
    assert!(failed["settings"].is_null());
    assert_eq!(chat("failed").json()["maxTokens"], 700);
    ui.post(path, json!({"enabled":false})).assert_success();
    chat("disabled").assert_success();
    assert_eq!(
        start("local").get(path).json(),
        json!({"enabled":false,"pending":[]})
    );
    #[cfg(feature = "cloud")]
    {
        let home = start("openrouter");
        assert_eq!(home.get(path).json()["enabled"], false);
        home.post(path, json!({"enabled":true})).assert_success();
        assert_eq!(start("openrouter").get(path).json()["enabled"], true);
        assert_eq!(ui.get(path).json()["enabled"], false);
    }
    stop.send(()).unwrap();
    assert_eq!(mock.join().unwrap(), 3);
    drop(ui);
    std::fs::remove_dir_all(root).unwrap();
}

const MANAGE: &str = "/api/extensions/manage";

fn tool_test() -> (Ui, std::path::PathBuf, TcpListener) {
    let dir = std::env::temp_dir().join(format!("vibdle-tools-{}", getrandom::u64().unwrap()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut cmd = cli();
    cmd.env("VIBDLE_CONFIG_DIR", &dir)
        .env("VIBDLE_TOOL_DEMO", "secret-sentinel")
        .env(
            "VIBDLE_LOCAL_BASE_URL",
            format!("http://{}/v1", listener.local_addr().unwrap()),
        );
    (Ui::start(cmd, "local"), dir, listener)
}
fn rest_entry(listener: &TcpListener, method: &str) -> Value {
    json!({"kind":"rest","id":"counts","mode":"auto","confirm":false,"method":method,
        "description":"생산 수량 조회","endpoint":{"url":format!("http://{}/counts",listener.local_addr().unwrap()),"keyEnv":"VIBDLE_TOOL_DEMO"},
        "schema":{"type":"object","properties":{"day":{"type":"integer"}},"required":["day"],"additionalProperties":false}})
}
fn extension_response(listener: &TcpListener, handler: impl FnOnce(Http) -> String) {
    let stream = accept(listener);
    let mut out = stream.try_clone().unwrap();
    let content = handler(Http::read(stream));
    write!(out,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",content.len()).unwrap();
}
fn model_text(text: &str) -> String {
    json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}],"usage":{"completion_tokens":12}}).to_string()
}
fn serve_catalog(listener: &TcpListener) {
    extension_response(listener, |req| {
        assert!(req.line.starts_with("GET /v1/models "));
        json!({"data":[{"id":"q"},{"id":"demo"},{"id":"qwen"}]}).to_string()
    });
}

#[test]
fn deep_review_checks_retractions_inside_the_quoted_sentence() {
    let (ui, _, listener) = tool_test();
    let source = "오후 3시 회의는 취소됐고 오후 5시로 바뀌었습니다.";
    let cases = [
        (source, source, "회의는 오후 3시로 확정됐습니다.", "BLOCKED"),
        (source, source, "회의는 오후 5시로 확정됐습니다.", "PASS"),
        (source, "오후 3시", "회의는 오후 3시입니다.", "BLOCKED"),
        (source, "오후 5시", "회의는 오후 5시입니다.", "PASS"),
        (
            "회의는 3시. 다음 수업은 취소됐습니다.",
            "3시",
            "회의는 3시입니다.",
            "PASS",
        ),
    ];
    let server = thread::spawn(move || {
        serve_catalog(&listener);
        for (_, quote, draft, _) in cases {
            extension_response(&listener, |_| model_text(draft));
            let pass = json!({"status":"PASS","source":"request","quote":quote,"finding":"확인"})
                .to_string();
            extension_response(&listener, |_| model_text(&pass));
        }
    });
    for (prompt, _, _, expected) in cases {
        let out = ui.post(
            "/api/deep",
            json!({"model":"q","prompt":prompt,"history":[]}),
        );
        let final_frame: Value = serde_json::from_str(out.text().lines().last().unwrap()).unwrap();
        assert_eq!(
            final_frame["result"]["reviews"][0]["review"]["status"],
            expected,
            "{}",
            out.text()
        );
    }
    server.join().unwrap();
}

#[test]
fn language_repair_discards_changed_numbers_but_keeps_valid_corrections() {
    let (ui, _, listener) = tool_test();
    let cases = [
        ("−12%", "+12%"),
        ("12%", "12%p"),
        ("12kg", "12g"),
        ("-12%", "-12%"),
    ];
    let server = thread::spawn(move || {
        serve_catalog(&listener);
        for (before, after) in cases {
            extension_response(&listener, |_| {
                model_text(&format!("{before} 前月 대비 결과"))
            });
            extension_response(&listener, |_| {
                model_text(&format!("{after} 전월 대비 결과"))
            });
        }
    });
    for (before, after) in cases {
        let output = ui
            .post(
                "/api/chat",
                json!({"model":"q", "history":[], "prompt":"수치 확인"}),
            )
            .json();
        if before == after {
            assert_eq!(output["languageAction"], "corrected");
            assert_eq!(output["reply"], format!("{before} 전월 대비 결과"));
        } else {
            assert_eq!(output["languageAction"], "filtered");
            assert_eq!(output["reply"], format!("{before} [filtered] 대비 결과"));
        }
    }
    server.join().unwrap();
}

#[test]
fn compatibility_retries_stop_on_cancel_or_connection_replacement() {
    let (ui, dir, listener) = tool_test();
    let id = "ff000000-0000-0000-0000-000000000001";
    thread::scope(|scope| {
        let catalog = scope.spawn(|| ui.get("/api/models"));
        serve_catalog(&listener);
        catalog.join().unwrap().assert_success();
        for (model, code, expected_error) in [
            ("q", 400, Some("사용자가 요청을 중단")),
            ("q", 422, Some("사용자가 요청을 중단")),
            ("q", 400, None),
            ("qwen", 422, Some("서버 연결 정보가 변경")),
        ] {
            let request = json!({"model":model,"prompt":"hello","history":[],"requestId":id});
            let response = scope.spawn(|| ui.post("/api/chat/stream", request));
            let mut out = accept(&listener);
            let first = Http::read(out.try_clone().unwrap());
            assert!(first.json()["stream_options"].is_object());
            if model == "qwen" {
                let update =
                    scope.spawn(|| ui.post("/api/servers", json!({"servers":[],"keyRevision":0})));
                serve_catalog(&listener);
                extension_response(&listener, |request| {
                    assert!(request.line.starts_with("GET /metrics "));
                    String::new()
                });
                assert_eq!(update.join().unwrap().json()["keyRevision"], 1);
            } else if expected_error.is_some() {
                assert_eq!(
                    ui.post("/api/cancel", json!({"id":id})).json()["cancelled"],
                    true
                );
            }
            let body = r#"{"error":"unsupported parameter stream_options"}"#;
            let sent = write!(
                out,
                "HTTP/1.1 {code} Bad Request\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            // A stopped request may already have dropped its connection.
            assert!(sent.is_ok() || expected_error.is_some());
            drop(out);
            if let Some(error) = expected_error {
                listener.set_nonblocking(true).unwrap();
                let deadline = Instant::now() + TIMEOUT;
                while !response.is_finished() {
                    assert_eq!(
                        listener.accept().unwrap_err().kind(),
                        std::io::ErrorKind::WouldBlock
                    );
                    assert!(Instant::now() < deadline);
                    thread::sleep(Duration::from_millis(2));
                }
                listener.set_nonblocking(false).unwrap();
                assert!(response.join().unwrap().text().contains(error));
            } else {
                extension_response(&listener, |second| {
                    assert!(second.json().get("stream_options").is_none());
                    model_text("ok")
                });
                assert_eq!(response.join().unwrap().json()["result"]["reply"], "ok");
            }
        }
    });
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn managed_rest_and_mcp_credentials_require_https_outside_loopback() {
    let (ui, dir, listener) = tool_test();
    let mut entry = rest_entry(&listener, "GET");
    entry["endpoint"]["url"] = json!("http://192.168.1.5/counts");
    for api_key in [false, true] {
        entry["endpoint"]["apiKey"] = json!(api_key);
        let mcp = json!({"kind":"mcp","id":"reports","mode":"manual","confirm":true,
            "allowedTools":["summary"],"server":{"transport":"http","endpoint":entry["endpoint"]}});
        for tool in [&entry, &mcp] {
            let blocked = ui.post(MANAGE, json!({"action":"add","revision":0,"entry":tool}));
            blocked.assert_error(400);
            assert!(
                blocked.text().contains("HTTPS") && !blocked.text().contains("secret-sentinel")
            );
        }
    }
    // Saving a tool validates its settings without issuing a request to the destination.
    entry["endpoint"]["url"] = json!("https://192.168.1.5/counts");
    ui.post(MANAGE, json!({"action":"add","revision":0,"entry":entry}))
        .assert_success();
    entry["endpoint"] = json!({"url":"http://192.168.1.5/counts"});
    ui.post(MANAGE, json!({"action":"edit","revision":1,"entry":entry}))
        .assert_success();
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn managed_tools_persist_validate_and_respect_explicit_selection() {
    let (ui, dir, listener) = tool_test();
    let mut entry = rest_entry(&listener, "GET");
    for url in [
        "http://8.8.8.8/x",
        "file:///tmp",
        "http://127.0.0.1/x?key=secret",
    ] {
        entry["endpoint"]["url"] = json!(url);
        ui.post(MANAGE, json!({"action":"add","revision":0,"entry":entry}))
            .assert_error(400);
    }
    entry = rest_entry(&listener, "GET");
    ui.post(MANAGE, json!({"action":"add","revision":0,"entry":entry}))
        .assert_success();
    ui.post(
        MANAGE,
        json!({"action":"remove","revision":0,"id":"counts"}),
    )
    .assert_error(400);
    ui.post(
        MANAGE,
        json!({"action":"mode","revision":1,"id":"counts","mode":"manual"}),
    )
    .assert_success();
    let skill = json!({"id":"daily","kind":"skill","mode":"auto","source":"---\nname: daily\ndescription: 일일 보고\n---\nSKILL_SENTINEL"});
    ui.post(MANAGE, json!({"action":"add","revision":2,"entry":skill}))
        .assert_success();
    let info = ui.get("/api/extensions");
    assert!(!info.text().contains("SKILL_SENTINEL"));
    assert!(!ui.get(MANAGE).text().contains("secret-sentinel"));
    let service = thread::spawn(move || {
        serve_catalog(&listener);
        for step in 0..6 {
            extension_response(&listener, |req| {
                if step == 3 {
                    assert!(req.line.starts_with("GET /counts?day=7 "));
                    assert_eq!(req.headers["authorization"], "Bearer secret-sentinel");
                    return json!({"total":101}).to_string();
                }
                let data = req.json();
                let guide = data["messages"][0]["content"].as_str().unwrap();
                assert!(!guide.contains("secret-sentinel") && !guide.contains("/counts"));
                if step <= 2 {
                    assert_eq!(guide.contains("rest.counts"), step != 0);
                    assert!(guide.contains("daily") && !guide.contains("SKILL_SENTINEL"));
                    if step == 1 {
                        return model_text("도구를 생략합니다.");
                    }
                    return model_text(&json!({"tasks":[{"task":"조회","tool":"rest.counts","arguments":{"day":7},"skill":"daily"}]}).to_string());
                }
                assert!(guide.contains("SKILL_SENTINEL"));
                assert!(data.to_string().contains("101"));
                model_text("생산량 101")
            });
        }
    });
    let ask = |prompt: &str| {
        ui.post(
            "/api/work",
            json!({"model":"qwen","history":[],"prompt":prompt}),
        )
    };
    assert!(ask("생산량 조회").text().contains("직접 지정 전용"));
    assert!(
        ask("@rest.counts 생산량 조회")
            .text()
            .contains("계획에 없습니다")
    );
    ui.post(
        MANAGE,
        json!({"action":"mode","revision":3,"id":"counts","mode":"auto"}),
    )
    .assert_success();
    let response = ask("7일 생산량을 일일 보고로 작성해 줘");
    assert!(
        response.text().contains("생산량 101"),
        "{}",
        response.text()
    );
    service.join().unwrap();
    drop(ui);
    let mut cmd = cli();
    cmd.env("VIBDLE_CONFIG_DIR", &dir);
    let ui = Ui::start(cmd, "local");
    assert_eq!(
        ui.get(MANAGE).json()["entries"]["daily"]["skill"]["body"],
        "SKILL_SENTINEL"
    );
    ui.post(
        MANAGE,
        json!({"action":"mode","revision":4,"mode":"off","id":"counts"}),
    )
    .assert_success();
    assert!(!ui.get("/api/extensions").text().contains("rest.counts"));
    ui.post(
        MANAGE,
        json!({"action":"remove","revision":5,"id":"counts"}),
    )
    .assert_success();
    assert!(ui.get(MANAGE).json()["entries"].get("counts").is_none());
    #[cfg(feature = "cloud")]
    assert_eq!(
        Ui::start(
            {
                let mut cmd = cli();
                cmd.env("VIBDLE_CONFIG_DIR", &dir);
                cmd
            },
            "openrouter"
        )
        .get(MANAGE)
        .json()["entries"],
        json!({})
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn writes_require_one_time_approval_before_any_execution() {
    let (ui, dir, listener) = tool_test();
    ui.post(
        MANAGE,
        json!({"action":"add","revision":0,"entry":rest_entry(&listener,"POST")}),
    )
    .assert_success();
    let service = thread::spawn(move || {
        serve_catalog(&listener);
        for n in 0..5 {
            extension_response(&listener, |req| {
                if n == 2 {
                    assert!(req.line.starts_with("POST /counts "));
                    assert_eq!(req.json(), json!({"day":7}));
                    return json!({"ok":true}).to_string();
                }
                assert!(req.line.starts_with("POST /v1/chat/completions "));
                if n < 2 {
                    model_text(&json!({"tasks":[{"task":"등록","tool":"rest.counts","arguments":{"day":7}}]}).to_string())
                } else {
                    model_text("처리 완료")
                }
            })
        }
    });
    for allow in [false, true] {
        let body = json!({"model":"qwen","history":[],"prompt":"7일 기록을 등록해 줘"}).to_string();
        let mut stream = TcpStream::connect(&ui.host).unwrap();
        configure(&stream);
        write!(stream,"POST /api/work HTTP/1.1\r\nHost: {}\r\nOrigin: {}\r\nX-Vibdle-Token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",ui.host,ui.origin,ui.token,body.len()).unwrap();
        let mut lines = BufReader::new(stream).lines().map(|s| s.unwrap());
        let approval = lines.by_ref().find(|s| s.contains("approvalId")).unwrap();
        let frame: Value = serde_json::from_str(&approval).unwrap();
        assert_eq!(frame["approval"][0]["arguments"]["day"], 7);
        let post = |id: Value| ui.post("/api/extensions/approval", json!({"id":id,"allow":allow}));
        post(json!("bad")).assert_error(409);
        post(frame["approvalId"].clone()).assert_success();
        post(frame["approvalId"].clone()).assert_error(409);
        let last = lines.last().unwrap();
        assert!(
            last.contains(if allow {
                "처리 완료"
            } else {
                "승인하지 않아"
            }),
            "{last}"
        );
    }
    service.join().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn remote_mcp_discovery_keeps_session_and_reads_sse() {
    let (ui, dir, listener) = tool_test();
    let server = json!({"transport":"http","endpoint":{"url":format!("http://{}/mcp",listener.local_addr().unwrap())}});
    let service = thread::spawn(move || {
        for i in 0..3 {
            let stream = accept(&listener);
            let mut out = stream.try_clone().unwrap();
            let req = Http::read(stream);
            let msg = req.json();
            if i > 0 {
                assert_eq!(req.headers["mcp-session-id"], "session1");
                assert_eq!(req.headers["mcp-protocol-version"], "2025-06-18");
            }
            let (status,headers,body)=match msg["method"].as_str().unwrap(){
                "initialize"=>("200 OK","Mcp-Session-Id: session1\r\nContent-Type: application/json",json!({"jsonrpc":"2.0","id":msg["id"],"result":{"capabilities":{"tools":{}},"protocolVersion":"2025-06-18"}}).to_string()),
                "notifications/initialized"=>("202 Accepted","Content-Type: application/json",String::new()),
                "tools/list"=>("200 OK","Content-Type: text/event-stream",format!("event: message\ndata: {}\n\n",json!({"jsonrpc":"2.0","id":msg["id"],"result":{"tools":[{"name":"search","inputSchema":{"type":"object"}}]}}))),
                _=>panic!("unexpected call")
            };
            write!(out,"HTTP/1.1 {status}\r\n{headers}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        }
    });
    let info = ui.post(MANAGE, json!({"action":"discover","server":server}));
    info.assert_success();
    assert_eq!(info.json()["tools"][0]["name"], "search");
    service.join().unwrap();
    assert!(!dir.exists());
}

#[test]
fn import_skill_and_discover_stdio_without_saving_until_confirmed() {
    let (ui, dir, listener) = tool_test();
    let endpoint = json!({"url":format!("http://{}/skill",listener.local_addr().unwrap()),"keyEnv":"VIBDLE_TOOL_DEMO","apiKey":true});
    let service = thread::spawn(move || {
        extension_response(&listener, |req| {
            assert_eq!(req.headers["x-api-key"], "secret-sentinel");
            assert!(req.line.starts_with("GET /skill "));
            json!({"source":"---\nname: weekly\ndescription: 주간 보고\ndisable-model-invocation: true\n---\n요약 지침"}).to_string()
        });
    });
    let imported = ui
        .post(MANAGE, json!({"action":"import","endpoint":endpoint}))
        .json();
    assert_eq!(imported["manual"], true);
    assert_eq!(imported["body"], "요약 지침");
    service.join().unwrap();
    let server =
        json!({"transport":"stdio","command":env!("CARGO_BIN_EXE_vibdle"),"args":["mcp-stats"]});
    let tools = ui
        .post(MANAGE, json!({"action":"discover","server":server}))
        .json();
    assert_eq!(tools["tools"][0]["name"], "summary");
    assert_eq!(ui.get(MANAGE).json()["entries"], json!({}));
    let entry = json!({"id":"reports","kind":"mcp","server":server,"mode":"manual","allowedTools":["summary"],"confirm":true});
    ui.post(MANAGE, json!({"action":"add","revision":0,"entry":entry}))
        .assert_success();
    let info = ui.get("/api/extensions").json();
    let tool = info["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "reports.summary")
        .unwrap();
    assert_eq!(tool["manual"], true);
    assert_eq!(tool["confirm"], true);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn templates_reject_stale_updates_and_invalid_items() {
    let (ui, dir, _listener) = tool_test();
    let path = "/api/templates";
    let data = ui.get(path).json();
    assert_eq!(data, json!({"revision":0,"items":[]}));
    let edited = json!({"revision":0,"items":[{"name":"업무","prompt":"일정 확인"}]});
    ui.post(path, edited.clone()).assert_success();
    ui.post(path, edited.clone()).assert_error(409);
    ui.post(
        path,
        json!({"revision":1,"items":[{"name":"","prompt":"내용"}]}),
    )
    .assert_error(400);
    assert_eq!(ui.get(path).json()["items"], edited["items"]);
    ui.post(path, json!({"revision":1,"items":[]}))
        .assert_success();
    assert_eq!(ui.get(path).json(), json!({"revision":2,"items":[]}));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn reject_oversized_documents_and_invalid_images_before_dispatch() {
    let ui = Ui::start(cli(), "local");
    for fields in [
        json!({"documents":"a".repeat(65536)}),
        json!({"image":"https://example.invalid/a.png"}),
    ] {
        let mut request = fields;
        request["model"] = json!("qwen");
        request["history"] = json!([]);
        request["prompt"] = json!("x");
        ui.post("/api/chat", request).assert_error(400);
    }
}

#[test]
fn personal_records_survive_restart_and_reject_stale_or_invalid_writes() {
    let (ui, dir, _unused) = tool_test();
    let path = "/api/personal";
    let file = dir.join("local/personal-v1.json");
    let start = |profile: &str| {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir);
        Ui::start(cmd, profile)
    };
    assert_eq!(ui.get(path).json(), json!({"items":[]}));
    let mut record =
        json!({"kind":"schedule","date":"2028-02-29","time":"15:30","text":"시제품 회의"});
    for (key, value) in [
        ("kind", "event"),
        ("date", "2027-02-29"),
        ("date", "2027-04-31"),
        ("date", "2027-00-00"),
        ("time", "24:00"),
        ("time", "09:67"),
        ("kind", "memo"),
        ("text", "  "),
    ] {
        let mut bad = record.clone();
        bad[key] = json!(value);
        ui.post(path, json!({"op":"add","record":bad}))
            .assert_error(400);
    }
    assert!(!file.exists());
    let add = json!({"op":"add","record":record});
    let item = ui.post(path, add.clone()).json()["item"].clone();
    assert_eq!(item["record"], record);
    assert_eq!(ui.post(path, add).json()["duplicate"], true);
    drop(ui);
    let ui = start("local");
    assert_eq!(ui.get(path).json()["items"], json!([item]));
    #[cfg(feature = "cloud")]
    assert_eq!(start("openrouter").get(path).json()["items"], json!([]));
    let second = start("local");
    for kind in ["diary", "memo"] {
        second.post(path,json!({"op":"add","record":{"kind":kind,"date":"2026-02-06","time":"","text":"새 기록"}})).assert_success();
    }
    record["time"] = json!("17:30");
    let change = json!({"op":"edit","id":item["id"], "version":1, "record":record});
    assert_eq!(
        ui.post(path, change.clone()).json()["item"]["record"],
        record
    );
    second.post(path, change).assert_error(409);
    second
        .post(path, json!({"op":"delete","id":item["id"], "version":1}))
        .assert_error(409);
    ui.post(path, json!({"op":"delete","id":item["id"], "version":2}))
        .assert_success();
    let items = second.get(path).json()["items"].clone();
    assert_eq!(items.as_array().unwrap().len(), 2);
    assert!(!items.to_string().contains("시제품"));
    std::fs::write(&file, "invalid").unwrap();
    ui.get(path).assert_error(500);
    ui.post(path, json!({"op":"add","record":record}))
        .assert_error(500);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "invalid");
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(feature = "cloud")]
#[test]
fn cloud_services_are_independent_revision_guarded_and_ephemeral() {
    let dir = std::env::temp_dir().join(format!("vibdle-cloud-{}", getrandom::u64().unwrap()));
    let start = |target: &str| {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir);
        Ui::start(cmd, target)
    };
    let ui = start("api");
    let status = ui.get("/api/status").json();
    assert_eq!(status["provider"], "openrouter");
    let providers: Vec<_> = status["providers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_eq!(providers, CLOUD_SERVICES);
    ui.get("/api/models").assert_error(409);
    // Without a key, or from a stale tab, a key check never contacts a provider.
    ui.post("/api/key/check", json!({"keyRevision":0}))
        .assert_error(403);
    ui.post("/api/key/check", json!({"keyRevision":7}))
        .assert_error(409);
    ui.post("/api/key/check", json!({})).assert_error(400);
    // A stale or mismatched tab must not cause a request to the current provider.
    ui.post(
        "/api/models",
        json!({"provider":"anthropic","keyRevision":0}),
    )
    .assert_error(409);
    ui.post(
        "/api/models",
        json!({"provider":"openrouter","keyRevision":1}),
    )
    .assert_error(409);
    for (i, id) in CLOUD_SERVICES.into_iter().enumerate() {
        let updated = ui
            .post(
                "/api/key",
                json!({"provider":id,"key":format!("dummy-secret-{id}"),"keyRevision":i}),
            )
            .json();
        assert_eq!(updated["provider"], id);
        assert_eq!(updated["keyRevision"], i + 1);
        assert_eq!(updated["keyConfigured"], true);
        assert_eq!(
            updated["providers"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|v| v["configured"] == true)
                .count(),
            i + 1
        );
        assert!(!updated.to_string().contains("dummy-secret"));
        ui.post(
            "/api/harness",
            json!({"model":"same-model","action":"read","keyRevision":i}),
        )
        .assert_error(409);
        ui.post(
            "/api/chat",
            json!({"model":"dummy","prompt":"test","history":[],"keyRevision":i}),
        )
        .assert_error(409);
    }
    ui.post("/api/key", json!({"provider":"other","key":"dummy"}))
        .assert_error(400);
    ui.post(
        "/api/key",
        json!({"provider":"openai","key":"key with space"}),
    )
    .assert_error(400);
    ui.post("/api/key", json!({"provider":"anthropic","keyRevision":1}))
        .assert_error(409);
    let before = ui.get("/api/status").json();
    assert_eq!(before["provider"], "anthropic");
    assert_eq!(before["keyRevision"], 3);
    let prefs = dir.join("openrouter/cloud-selection-v1.json");
    let saved = std::fs::read(&prefs).unwrap();
    for (route, body) in [
        (
            "/api/key",
            json!({"provider":"gemini","key":"dummy-secret-removed","keyRevision":3}),
        ),
        (
            "/api/selection",
            json!({"provider":"gemini","model":{"id":"valid-model"},"keyRevision":3}),
        ),
    ] {
        let response = ui.post(route, body);
        response.assert_error(400);
        assert!(!response.text().contains("dummy-secret"));
        assert_eq!(ui.get("/api/status").json(), before);
        assert_eq!(std::fs::read(&prefs).unwrap(), saved);
    }
    // A model ID matching any registered secret is rejected, including inactive keys.
    for id in CLOUD_SERVICES {
        ui.post(
            "/api/selection",
            json!({"provider":"anthropic","model":{"id":format!("dummy-secret-{id}")},"keyRevision":3}),
        )
        .assert_error(400);
    }
    let switching = ui
        .post("/api/key", json!({"provider":"openai","keyRevision":3}))
        .json();
    assert_eq!(switching["provider"], "openai");
    assert_eq!(switching["keyConfigured"], true);
    let cleared = ui
        .post(
            "/api/key",
            json!({"provider":"anthropic","key":"","keyRevision":4}),
        )
        .json();
    assert_eq!(cleared["provider"], "openai");
    assert_eq!(cleared["keyConfigured"], true);
    ui.post("/api/key", json!({"provider":"anthropic","keyRevision":5}))
        .assert_error(400);
    let cleared = ui
        .post(
            "/api/key",
            json!({"provider":"openai","key":"","keyRevision":5}),
        )
        .json();
    assert_eq!(cleared["keyConfigured"], false);
    assert_eq!(cleared["provider"], "openai");
    ui.post(
        "/api/chat",
        json!({"model":"x","prompt":"test","history":[],"keyRevision":6}),
    )
    .assert_error(403);
    let restored = ui
        .post("/api/key", json!({"provider":"openrouter","keyRevision":6}))
        .json();
    assert_eq!(restored["keyConfigured"], true);
    assert!(!ui.get("/api/status").text().contains("dummy-secret"));
    drop(ui);
    // Previously shipped launchers used the legacy subcommand.
    let next = start("cloud");
    let info = next.get("/api/status").json();
    assert_eq!(info, status);
    drop(next);
    if dir.exists() {
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(feature = "cloud")]
#[test]
#[ignore = "uses the OS credential store with synthetic keys in a unique scope"]
fn cloud_os_vault_survives_restart_and_forgets_deleted_keys() {
    let dir = std::env::temp_dir().join(format!("vibdle-vault-{}", getrandom::u64().unwrap()));
    let start = || {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir)
            .env_remove("VIBDLE_KEY_STORAGE")
            .env_remove("RIZZ_KEY_STORAGE");
        Ui::start(cmd, "api")
    };
    let initial = start();
    let status = initial.get("/api/status").json();
    assert!(status["keyStore"].is_string());
    assert!(
        status["providers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["configured"] == false && p["readFailed"] == false)
    );
    for provider in CLOUD_SERVICES {
        let response = initial.post(
            "/api/key",
            json!({"provider":provider,"key":format!("dummy-vault-{provider}")}),
        );
        response.assert_success();
        assert!(!response.text().contains("dummy-vault-"));
    }
    initial
        .post(
            "/api/key",
            json!({"provider":"openai","key":"dummy-vault-replacement"}),
        )
        .assert_success();
    drop(initial);
    let second = start();
    let restored = second.get("/api/status");
    assert!(!restored.text().contains("dummy-vault-"));
    let data = restored.json();
    assert_eq!(data["provider"], "openai");
    assert_eq!(data["keyConfigured"], true);
    assert!(
        data["providers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["source"] == "saved")
    );
    for provider in CLOUD_SERVICES {
        second
            .post("/api/key", json!({"provider":provider}))
            .assert_success();
        second
            .post("/api/key", json!({"provider":provider,"key":""}))
            .assert_success();
    }
    second
        .post(
            "/api/key",
            json!({"provider":"openai","key":"dummy-vault-ephemeral","remember":false}),
        )
        .assert_success();
    drop(second);
    let third = start();
    let mut expected = status;
    expected["provider"] = json!("openai");
    assert_eq!(third.get("/api/status").json(), expected);
    let prefs = std::fs::read_to_string(dir.join("openrouter/cloud-selection-v1.json")).unwrap();
    assert!(!prefs.contains("dummy-vault-"));
    drop(third);
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(feature = "cloud")]
#[test]
fn retired_cloud_provider_requires_a_choice_and_preserves_supported_models() {
    let dir = std::env::temp_dir().join(format!("vibdle-retired-{}", getrandom::u64().unwrap()));
    let path = dir.join("openrouter/cloud-selection-v1.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut saved = json!({"provider":"openai","models":{
        "gemini":{"id":"old-model"},
        "openrouter":{"id":"google/gemini-example","manual":true},
        "openai":{"id":"other-model"}
    }});
    let start = || {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir)
            .env("OPENROUTER_API_KEY", "demo-router")
            .env("GEMINI_API_KEY", "unused-old-key");
        Ui::start(cmd, "api")
    };
    std::fs::write(&path, saved.to_string()).unwrap();
    let info = start().get("/api/status").json();
    assert_eq!(info["provider"], "openai");
    assert_eq!(info["lastModel"]["id"], "other-model");

    saved["provider"] = json!("gemini");
    std::fs::write(&path, saved.to_string()).unwrap();
    let ui = start();
    let info = ui.get("/api/status").json();
    assert_eq!(info.get("provider"), Some(&Value::Null));
    assert!(info["lastModel"].is_null());
    assert_eq!(info["keyConfigured"], false);
    ui.get("/api/models").assert_error(409);
    ui.post(
        "/api/selection",
        json!({"provider":"openrouter","model":{"id":"test"},"keyRevision":0}),
    )
    .assert_error(409);
    let status = ui
        .post("/api/key", json!({"provider":"openrouter","keyRevision":0}))
        .json();
    assert_eq!(status["lastModel"], saved["models"]["openrouter"]);
    let updated: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(updated["provider"], "openrouter");
    assert!(updated["models"].get("gemini").is_none());
    assert_eq!(updated["models"]["openai"]["id"], "other-model");
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(feature = "cloud")]
#[test]
fn cloud_selection_follows_the_last_provider_and_model_but_never_the_key() {
    let dir = std::env::temp_dir().join(format!("vibdle-choices-{}", getrandom::u64().unwrap()));
    let path = dir.join("openrouter/cloud-selection-v1.json");
    let start = |profile: &str| {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir);
        Ui::start(cmd, profile)
    };
    let ui = start("api");
    let info = ui.get("/api/status").json();
    assert_eq!(info["provider"], "openrouter");
    assert!(info["lastModel"].is_null());
    for (n, provider) in ["openrouter", "anthropic", "openai"]
        .into_iter()
        .enumerate()
    {
        let changed = ui.post(
            "/api/key",
            json!({"provider":provider,"key":"demo-private","keyRevision":n}),
        );
        changed.assert_success();
        let mut edit = json!({"provider":provider,"keyRevision":n+1,
            "model":{"id":format!("{provider}-model"),"manual":provider=="anthropic"}});
        ui.post("/api/selection", edit.clone()).assert_success();
        edit["keyRevision"] = json!(n);
        ui.post("/api/selection", edit).assert_error(409);
    }
    for id in ["", "demo-private", "invalid model", "@vibdle-auto"] {
        ui.post(
            "/api/selection",
            json!({"provider":"openai","keyRevision":3,"model":{"id":id}}),
        )
        .assert_error(400);
    }
    ui.post(
        "/api/selection",
        json!({"provider":"anthropic","keyRevision":3,"model":{"id":"unrelated"}}),
    )
    .assert_error(409);
    drop(ui);

    let next = start("api");
    let restored = next.get("/api/status").json();
    assert_eq!(restored["provider"], "openai");
    assert_eq!(
        restored["lastModel"],
        json!({"id":"openai-model","manual":false})
    );
    assert_eq!(restored["keyConfigured"], false);
    let changed = next
        .post(
            "/api/key",
            json!({"provider":"anthropic","key":"another-private","keyRevision":0}),
        )
        .json();
    assert_eq!(
        changed["lastModel"],
        json!({"id":"anthropic-model","manual":true})
    );
    drop(next);
    let data = std::fs::read_to_string(&path).unwrap();
    assert!(!data.contains("private"));
    let file: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(
        file["models"].as_object().unwrap().len(),
        CLOUD_SERVICES.len()
    );
    assert_eq!(file["provider"], "anthropic");
    assert_eq!(
        start("openrouter").get("/api/status").json()["lastModel"]["id"],
        "openrouter-model"
    );
    assert_eq!(
        start("api").get("/api/status").json()["provider"],
        "anthropic"
    );
    start("local")
        .post("/api/selection", json!({}))
        .assert_error(404);
    std::fs::write(&path, b"{ malformed").unwrap();
    assert_eq!(start("api").get("/api/status").json(), info);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn damaged_records_are_isolated_without_overwriting_the_archive() {
    let (ui, dir, _unused) = tool_test();
    let file = dir.join("local/conversations-v1.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let api = "/api/conversations";
    let good = json!({"version":1,"chat":{"id":"good","title":"정상","entries":[{"kind":"chat","prompt":"질문","reply":"보존"}]}});
    let bad = json!({"version":1,"chat":{"id":"bad","title":"미지원","entries":[{"kind":"unknown","prompt":"알 수 없음"}]}});
    let duplicate = json!({"version":2,"chat":{"id":"twice","title":"중복","entries":[]}});
    for records in [
        json!([good, bad]),
        json!([good, {"version":1,"chat":{"id":"bad","title":"손상","entries":[{"kind":"chat","prompt":"질문","artifact":{"number":1}}]}}]),
        json!([good, duplicate, duplicate]),
        json!([good,{"newSchema":2}]),
    ] {
        let original = json!({"activeId":"bad","chats":records}).to_string();
        std::fs::write(&file, &original).unwrap();
        let data = ui.get(api).json();
        assert!(data["recovery"].is_string());
        assert_eq!(data["chats"], json!([good]));
        assert!(data["activeId"].is_null());
        ui.post(api, json!({"op":"select","id":"good"}))
            .assert_success();
        ui.post(api, json!({"op":"delete","id":"good","version":1}))
            .assert_error(409);
        ui.post(
            api,
            json!({"op":"save","chat":good["chat"],"version":1,"activate":true}),
        )
        .assert_error(409);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
    }
    for unknown in ["{", r#"{"chats":[],"schema":99}"#] {
        std::fs::write(&file, unknown).unwrap();
        ui.get(api).assert_error(500);
        ui.post(api, json!({"op":"delete","id":"good","version":1}))
            .assert_error(500);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), unknown);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn conversation_archive_survives_restart_and_keeps_chats_and_profiles_separate() {
    let (ui, dir, _unused) = tool_test();
    let start = |profile: &str| {
        let mut cmd = cli();
        cmd.env("VIBDLE_CONFIG_DIR", &dir);
        Ui::start(cmd, profile)
    };
    let work = "/api/conversations";
    let personal = "/api/personal/conversations";
    let file = dir.join("local/conversations-v1.json");
    let empty = json!({"activeId":null,"chats":[]});
    assert_eq!(ui.get(work).json(), empty);
    assert!(!file.exists());
    let mut first = json!({"op":"save","version":0,"activate":true,
        "chat":{"id":"first","title":"질문 하나","entries":[{"kind":"chat","prompt":"질문","reply":"답변"}]}});
    let mut second = first.clone();
    second["chat"]["id"] = json!("second");
    second["chat"]["title"] = json!("다른 대화");
    let mut private = first.clone();
    private["chat"]["entries"][0] =
        json!({"kind":"personal","prompt":"일정","reply":"내일 회의","records":["r1"]});
    ui.post(work, private.clone()).assert_error(400);
    ui.post(personal, first.clone()).assert_error(400);
    ui.post(personal, private.clone()).assert_success();
    assert_eq!(ui.get(work).json(), empty);
    for (key, value) in [
        ("apiKey", json!("private")),
        ("documents", json!(["raw"])),
        ("pending", json!(true)),
        ("extra", json!({"mcp":"raw"})),
    ] {
        let mut invalid = first.clone();
        invalid["chat"]["entries"][0][key] = value;
        ui.post(work, invalid).assert_error(400);
    }
    ui.post(work, first.clone()).assert_success();
    drop(ui);
    let ui = start("local");
    let other = start("local");
    let saved = ui.get(work).json();
    let updated = &saved["chats"][0]["updated"];
    assert!(updated.as_u64().is_some_and(|ms| ms > 1_700_000_000_000));
    assert_eq!(
        saved,
        json!({"activeId":"first","chats":[{"version":1,"updated":updated,"chat":first["chat"]}]})
    );
    assert_eq!(ui.get(personal).json()["chats"][0]["chat"], private["chat"]);
    #[cfg(feature = "cloud")]
    assert_eq!(start("api").get(work).json(), empty);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    first["version"] = json!(1);
    first["activate"] = json!(false);
    first["chat"]["entries"][0]["reply"] = json!("고친 답변");
    std::thread::scope(|scope| {
        scope.spawn(|| assert_eq!(ui.post(work, first.clone()).json()["version"], 2));
        scope.spawn(|| other.post(work, second).assert_success());
    });
    let all = ui.get(work).json();
    assert_eq!(all["chats"].as_array().unwrap().len(), 2);
    let summary = ui.post(work, json!({"op":"list"})).json();
    let deferred = summary["chats"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["chat"]["id"] == "first")
        .unwrap();
    assert_eq!(deferred["chat"]["deferred"], true);
    assert!(deferred["chat"].get("entries").is_none());
    assert_eq!(
        ui.post(work, json!({"op":"open","id":"first"})).json()["chat"],
        first["chat"]
    );
    let before_selection = std::fs::read(&file).unwrap();
    assert_eq!(all["activeId"], "second");
    other.post(work, first.clone()).assert_error(409);
    other
        .post(work, json!({"op":"delete","id":"first","version":1}))
        .assert_error(409);
    ui.post(work, json!({"op":"select","id":null}))
        .assert_success();
    assert_eq!(other.get(work).json()["activeId"], Value::Null);
    ui.post(work, json!({"op":"select","id":"first"}))
        .assert_success();
    assert_eq!(other.get(work).json()["activeId"], "first");
    assert_eq!(std::fs::read(&file).unwrap(), before_selection);
    assert_eq!(
        start("local").post(work, json!({"op":"list"})).json()["activeId"],
        "first"
    );
    ui.post(work, json!({"op":"delete","id":"first","version":2}))
        .assert_success();
    first["version"] = json!(2);
    other.post(work, first.clone()).assert_error(409);
    assert_eq!(other.get(work).json()["activeId"], Value::Null);
    assert!(!other.get(work).text().contains("고친 답변"));
    std::fs::write(&file, "damaged").unwrap();
    ui.get(work).assert_error(500);
    ui.post(work, first.clone()).assert_error(500);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "damaged");
    #[cfg(unix)]
    {
        let outside = dir.join("unrelated");
        std::fs::rename(&file, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &file).unwrap();
        ui.get(work).assert_error(500);
        ui.post(work, first).assert_error(500);
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "damaged");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cancelling_a_waiting_request_does_not_require_a_free_worker() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dir = std::env::temp_dir().join(format!("vibdle-wait-{}", getrandom::u64().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let mut command = cli();
    for key in ["TMPDIR", "TEMP", "TMP", "VIBDLE_CONFIG_DIR"] {
        command.env(key, &dir);
    }
    command.env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let ui = Ui::start(command, "local");
    thread::scope(|scope| {
        let held = scope.spawn(|| {
            ui.post(
                "/api/agents",
                json!({"model":"demo","tasks":["one","two","three"]}),
            )
        });
        serve_catalog(&listener);
        // All three slots remain occupied. Do not release them until
        // cancellation is acknowledged and the queued request has exited.
        let active = (0..3)
            .map(|_| {
                let stream = accept(&listener);
                let req = Http::read(stream.try_clone().unwrap());
                assert!(req.line.starts_with("POST /v1/chat/completions "));
                stream
            })
            .collect::<Vec<_>>();
        let id = "00000000-0000-0000-0000-000000000007";
        ui.post("/api/optimization", json!({"enabled":true}))
            .assert_success();
        for path in ["/api/agents", "/api/work", "/api/deep"] {
            let body = if path == "/api/agents" {
                json!({"requestId":id,"model":"demo","tasks":["wait"]})
            } else {
                json!({"requestId":id,"model":"demo","prompt":"wait","history":[]})
            };
            let ui = &ui;
            let (tx, rx) = mpsc::channel();
            scope.spawn(move || tx.send(ui.post(path, body)).unwrap());
            if path != "/api/agents" {
                extension_response(&listener, |req| {
                    assert_eq!(req.json()["messages"][1]["content"], "wait");
                    if path == "/api/work" {
                        model_text(r#"{"tasks":[{"task":"wait"}]}"#)
                    } else {
                        model_text("Draft")
                    }
                });
            }
            let progress = || ui.post("/api/agents/progress", json!({"id":id})).json();
            if path != "/api/deep" {
                let deadline = Instant::now() + TIMEOUT;
                while progress()["states"] != json!(["queued"]) {
                    assert!(Instant::now() < deadline);
                    thread::sleep(Duration::from_millis(5));
                }
            }
            thread::sleep(Duration::from_millis(80));
            let start = Instant::now();
            assert_eq!(
                ui.post("/api/cancel", json!({"id":id})).json()["cancelled"],
                true
            );
            let response = rx
                .recv_timeout(Duration::from_millis(500))
                .unwrap_or_else(|e| panic!("{path} {e:?} progress={}", progress()));
            assert!(start.elapsed() < Duration::from_millis(500));
            assert!(
                response.text().contains("사용자가 요청을 중단"),
                "{}",
                response.text()
            );
            assert!(!response.text().contains("연결 정보가 변경"));
            if path == "/api/agents" {
                assert_eq!(response.json()["results"][0]["skipped"], true);
            }
            assert_eq!(progress()["states"], json!([]));
            assert_eq!(ui.get("/api/optimization").json()["pending"], json!([]));
            assert_eq!(
                ui.get("/api/agents").json()["states"],
                json!(["running", "running", "running"])
            );
        }
        // A second process shares the worker locks, but replacing its
        // connection is a distinct reason for abandoning the queued request.
        thread::scope(|scope| {
            let mut command = cli();
            for key in ["TMPDIR", "TEMP", "TMP", "VIBDLE_CONFIG_DIR"] {
                command.env(key, &dir);
            }
            let other = Arc::new(Ui::start(command, "local"));
            let sending = Arc::clone(&other);
            let queued = scope.spawn(move || {
                sending.post("/api/agents", json!({"model":"demo","tasks":["wait"]}))
            });
            let deadline = Instant::now() + TIMEOUT;
            while other.get("/api/agents").json()["states"] != json!(["queued"]) {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
            other
                .post("/api/servers", json!({"servers":[]}))
                .assert_success();
            let result = queued.join().unwrap().json();
            assert_eq!(result["results"][0]["skipped"], true);
            assert_eq!(
                result["results"][0]["error"],
                "서버 연결 정보가 변경되었습니다."
            );
        });
        listener.set_nonblocking(true).unwrap();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        let reply = model_text("ok");
        for mut stream in active {
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",reply.len()).unwrap();
        }
        held.join().unwrap().assert_success();
    });
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn web_limits_and_utf8_batch_boundaries_match_cli_without_prior_listing() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut command = cli();
    command.env(
        "VIBDLE_LOCAL_BASE_URL",
        format!("http://{}/v1", listener.local_addr().unwrap()),
    );
    let ui = Ui::start(command, "local");
    let boundary = "한".repeat(21_845) + "a";
    listener.set_nonblocking(true).unwrap();
    for tasks in [
        vec![],
        vec!["한".to_owned(); 33],
        vec!["첫째".into(), "  ".into()],
        vec!["첫째".into(), boundary.clone() + "a"],
    ] {
        ui.post("/api/agents", json!({"model":"demo","tasks":tasks}))
            .assert_error(400);
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    listener.set_nonblocking(false).unwrap();
    let server = thread::spawn(move || {
        extension_response(&listener, |req| {
            assert!(req.line.starts_with("GET /v1/models "));
            json!({"data":[{"id":"demo","max_output_tokens":2048}]}).to_string()
        });
        for i in 0..35 {
            extension_response(&listener, |req| {
                assert!(req.line.starts_with("POST /v1/chat/completions "));
                let body = req.json();
                assert_eq!(
                    body["max_tokens"],
                    if i == 0 || i == 2 { 1024 } else { 2048 }
                );
                if i == 2 {
                    assert_eq!(
                        body["messages"][1]["content"].as_str().unwrap().len(),
                        65_536
                    );
                }
                model_text("응답")
            });
        }
    });
    for budget in [1024, 16384] {
        let result = ui.post(
            "/api/chat",
            json!({"model":"demo","prompt":"질문","history":[],"maxTokens":budget}),
        );
        assert_eq!(result.json()["maxTokens"], budget.min(2048));
    }
    for (tasks, budget) in [(vec![boundary], 1024), (vec!["작업".to_owned(); 32], 16384)] {
        let result = ui
            .post(
                "/api/agents",
                json!({"model":"demo","tasks":tasks,"maxTokens":budget}),
            )
            .json();
        let replies = result["results"].as_array().unwrap();
        assert_eq!(replies.len(), tasks.len());
        assert!(replies.iter().all(|r| r["maxTokens"] == budget.min(2048)));
    }
    server.join().unwrap();
}

#[test]
fn a_context_rejection_shrinks_the_answer_once_and_reports_its_own_kind() {
    let (ui, dir, listener) = tool_test();
    let reject = |listener: &TcpListener, text: &str| {
        let mut out = accept(listener);
        let sent = Http::read(out.try_clone().unwrap()).json();
        let body = json!({"error":{"message":text}}).to_string();
        write!(
            out,
            "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        sent
    };
    thread::scope(|scope| {
        let ask = || {
            scope.spawn(|| {
                ui.post(
                    "/api/chat",
                    json!({"model":"q","prompt":"hello there my friend","history":[]}),
                )
            })
        };
        let first = ask();
        serve_catalog(&listener);
        let text = "This model's maximum context length is 2000 tokens. However, you requested 9000 tokens (1200 in the messages, 7800 in the completion).";
        assert!(reject(&listener, text)["max_tokens"].as_u64().unwrap() > 800);
        extension_response(&listener, |request| {
            assert_eq!(request.json()["max_tokens"], 800);
            model_text("Hello")
        });
        assert_eq!(first.join().unwrap().json()["reply"], "Hello");
        let second = ask();
        reject(
            &listener,
            "maximum context length is 2000 tokens SENTINEL (2500 in the messages, 1 in the completion)",
        );
        let error = second.join().unwrap().json();
        assert_eq!(error["errorKind"], "context", "{error}");
        assert!(!error.to_string().contains("SENTINEL"));
    });
    drop(ui);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn stopping_drops_the_upstream_connection_before_and_during_the_answer() {
    let (ui, dir, listener) = tool_test();
    let id = "ff000000-0000-0000-0000-000000000002";
    thread::scope(|scope| {
        let catalog = scope.spawn(|| ui.get("/api/models"));
        serve_catalog(&listener);
        catalog.join().unwrap().assert_success();
        for (path, started) in [
            ("/api/chat/stream", false),
            ("/api/chat/stream", true),
            ("/api/chat", false),
        ] {
            let request = json!({"model":"q","prompt":"hello","history":[],"requestId":id});
            let response = scope.spawn(|| ui.post(path, request));
            let mut out = accept(&listener);
            Http::read(out.try_clone().unwrap());
            if started {
                out.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"part\"}}]}\n\n")
                    .unwrap();
            }
            // Long enough for a waiting notice, which only a stream carries.
            thread::sleep(Duration::from_millis(2300));
            assert_eq!(
                ui.post("/api/cancel", json!({"id":id})).json()["cancelled"],
                true
            );
            let stopped = Instant::now();
            assert_eq!(out.read(&mut [0; 16]).unwrap_or(0), 0);
            let text = response.join().unwrap().text().to_owned();
            assert!(stopped.elapsed() < Duration::from_secs(2));
            let last: Value = serde_json::from_str(text.lines().last().unwrap()).unwrap();
            assert_eq!(last["errorKind"], "cancelled", "{text}");
            assert_eq!(
                text.contains("\"waitingMs\":2"),
                path.ends_with("stream") && !started,
                "{text}"
            );
        }
    });
    drop(ui);
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn slow_extension_servers_start_together_and_decomposed_folders_load() {
    let (_, dir, _) = tool_test();
    let local = dir.join("local");
    let folder = "\u{1112}\u{116c}\u{110b}\u{1174}";
    std::fs::create_dir_all(local.join("skills").join(folder)).unwrap();
    std::fs::write(
        local.join("skills").join(folder).join("SKILL.md"),
        "---\nname: 회의\ndescription: 회의록\n---\n본문",
    )
    .unwrap();
    let hello = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}}}}"#;
    let list = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"run","inputSchema":{"type":"object"}}]}}"#;
    let server = json!({"command":"/bin/sh","allowedTools":["run"],
        "args":["-c", format!("sleep 1; read a; echo '{hello}'; read a; read a; echo '{list}'; read a")]});
    std::fs::write(
        local.join("mcp.json"),
        json!({"mcpServers":{"a":server,"b":server,"c":server,"d":server}}).to_string(),
    )
    .unwrap();
    let mut command = cli();
    command.env("VIBDLE_CONFIG_DIR", &dir);
    let ui = Ui::start(command, "local");
    let started = Instant::now();
    let info = ui.get("/api/extensions").json();
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(info["warnings"], json!([]));
    assert_eq!(info["tools"].as_array().unwrap().len(), 5);
    assert!(
        info["skills"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "회의")
    );
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_damaged_server_list_is_kept_and_explained() {
    let dir = std::env::temp_dir().join(format!("vibdle-damaged-{}", getrandom::u64().unwrap()));
    let folder = dir.join("local");
    let file = folder.join("servers-v1.json");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(&file, "[{\"name\":").unwrap();
    let mut command = cli();
    command.env("VIBDLE_CONFIG_DIR", &dir);
    let ui = Ui::start(command, "local");
    let status = ui.get("/api/servers").json();
    let message = status["settingsError"].as_str().unwrap();
    assert!(message.contains(file.to_str().unwrap()), "{message}");
    assert_eq!(status["servers"], json!([]));
    for (path, body) in [
        ("/api/models", None),
        (
            "/api/chat",
            Some(json!({"model":"m","prompt":"hello","history":[]})),
        ),
    ] {
        let reply = body.map_or_else(|| ui.get(path), |body| ui.post(path, body));
        assert!(reply.status() >= 400, "{}", reply.text());
        assert_eq!(reply.json()["errorKind"], "settings", "{}", reply.text());
    }
    assert_eq!(std::fs::read(&file).unwrap(), b"[{\"name\":");
    let servers = json!({"servers":[{"name":"new","url":"http://127.0.0.1:9/v1"}]});
    let saved = ui.post("/api/servers", servers);
    saved.assert_success();
    assert!(saved.json()["settingsError"].is_null());
    let kept = std::fs::read_dir(&folder)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().contains("servers-v1.damaged-"))
        .unwrap();
    assert_eq!(std::fs::read(kept).unwrap(), b"[{\"name\":");
    assert!(
        std::fs::read_to_string(&file)
            .unwrap()
            .contains("127.0.0.1:9")
    );
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn an_unfinished_browser_request_is_closed_after_five_seconds() {
    let ui = Ui::start(cli(), "local");
    let mut stream = TcpStream::connect(&ui.host).unwrap();
    configure(&stream);
    stream.write_all(b"GET / HTTP/1.1\r\nHost:").unwrap();
    let started = Instant::now();
    let _ = stream.read_to_end(&mut Vec::new());
    let elapsed = started.elapsed();
    assert!(
        elapsed > Duration::from_secs(4) && elapsed < Duration::from_secs(8),
        "{elapsed:?}"
    );
}

#[test]
fn questions_templates_and_personal_records_have_size_limits() {
    let (ui, dir, _listener) = tool_test();
    let question = |size: usize| json!({"model":"demo","prompt":"a".repeat(size),"history":[]});
    ui.post("/api/chat", question(65537)).assert_error(400);
    let record = |text: String| json!({"op":"add","record":{"kind":"memo","date":"2026-01-02","time":"","text":text}});
    ui.post("/api/personal", record("a".repeat(65536)))
        .assert_success();
    ui.post("/api/personal", record("a".repeat(65537)))
        .assert_error(400);
    let templates = |count: usize| {
        let items = vec![json!({"name":"양식","prompt":"내용"}); count];
        json!({"revision":0,"items":items})
    };
    ui.post("/api/templates", templates(41)).assert_error(400);
    ui.post("/api/templates", templates(40)).assert_success();
    // Trailing spaces keep the JSON valid, so only its size decides.
    let padded = |name: &str, path: &str, limit: usize| {
        let file = dir.join("local").join(name);
        let mut data = std::fs::read(&file).unwrap();
        data.resize(limit, b' ');
        std::fs::write(&file, &data).unwrap();
        ui.get(path).assert_success();
        data.push(b' ');
        std::fs::write(&file, &data).unwrap();
        ui.get(path).assert_error(500);
    };
    padded("personal-v1.json", "/api/personal", 16 * 1024 * 1024);
    padded("templates-v1.json", "/api/templates", 512 * 1024);
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}

// Answers every connection on its own thread, so a slow reply holds nobody up.
struct Mock {
    address: String,
    stop: Arc<std::sync::atomic::AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Mock {
    fn new(handler: impl Fn(&Http) -> String + Send + Sync + 'static) -> Self {
        use std::sync::atomic::{AtomicBool, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let stop = Arc::new(AtomicBool::new(false));
        let (done, handler) = (stop.clone(), Arc::new(handler));
        let thread = thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                let Ok((stream, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                };
                let handler = handler.clone();
                thread::spawn(move || {
                    configure(&stream);
                    let mut out = stream.try_clone().unwrap();
                    let reply = handler(&Http::read(stream));
                    let _ = out.write_all(reply.as_bytes());
                });
            }
        });
        Self {
            address,
            stop,
            thread: Some(thread),
        }
    }
    fn url(&self) -> String {
        format!("http://{}/v1", self.address)
    }
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = self.thread.take().unwrap().join();
    }
}
fn http(status: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}
fn listing(id: &str) -> String {
    http("200 OK", &json!({"data":[{"id":id}]}).to_string())
}

fn register(ui: &Ui, mock: &Mock) -> Value {
    let saved = ui.post(
        "/api/servers",
        json!({"servers":[{"name":"사내","url":mock.url(),"model":"m"}]}),
    );
    saved.assert_success();
    saved.json()["keyRevision"].clone()
}

#[test]
fn one_failure_does_not_pause_the_only_registered_server() {
    let mock = Mock::new(|request| {
        if request.line.contains("/models ") {
            return listing("m");
        }
        if request.line.contains("/metrics ") {
            return http("404 Not Found", "{}");
        }
        let body = request.json();
        let prompt = body["messages"].as_array().unwrap().last().unwrap()["content"].to_string();
        if prompt.contains("fail") {
            // The others start only after this failure is known.
            return http("500 Internal Server Error", "{}");
        }
        thread::sleep(Duration::from_millis(100));
        http("200 OK", &model_text("완료"))
    });
    let ui = Ui::start(cli(), "local");
    let revision = register(&ui, &mock);
    let reply = ui.post(
        "/api/agents",
        json!({"model":"m","tasks":["fail","2","3","4","5","6"],"keyRevision":revision}),
    );
    let results = reply.json()["results"].as_array().unwrap().clone();
    assert!(results[0]["error"].is_string());
    for result in &results[1..] {
        assert_eq!(result["reply"], "완료", "{}", reply.text());
    }
    assert_eq!(ui.get("/api/load").json()["servers"][0]["cooldown"], true);
    for model in ["m", "@vibdle-auto"] {
        ui.post(
            "/api/chat",
            json!({"model":model,"prompt":"다음 질문","history":[],"keyRevision":revision}),
        )
        .assert_success();
    }
}

#[test]
fn a_server_too_busy_to_list_its_models_still_receives_questions() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let slow = Arc::new(AtomicBool::new(true));
    let listings = Arc::new(AtomicUsize::new(0));
    let (busy, count) = (slow.clone(), listings.clone());
    let mock = Mock::new(move |request| {
        if request.line.contains("/models ") {
            count.fetch_add(1, Ordering::SeqCst);
            if busy.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_secs(if cfg!(windows) { 7 } else { 4 }));
            }
            return listing("m");
        }
        if request.line.contains("/metrics ") {
            return http("404 Not Found", "{}");
        }
        assert_eq!(request.json()["model"], "m");
        http("200 OK", &model_text("완료"))
    });
    let ui = Ui::start(cli(), "local");
    let revision = register(&ui, &mock);
    let ask = |model: &str| {
        let reply = ui.post(
            "/api/chat",
            json!({"model":model,"prompt":"다음 질문","history":[],"keyRevision":revision}),
        );
        assert_eq!(reply.json()["reply"], "완료", "{}", reply.text());
    };
    ask("m");
    // The next questions do not wait for the listing again.
    let before = listings.load(Ordering::SeqCst);
    let start = Instant::now();
    ask("m");
    ask("@vibdle-auto");
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(listings.load(Ordering::SeqCst), before);
    // Checking the servers by hand measures them again.
    slow.store(false, Ordering::SeqCst);
    assert_eq!(ui.get("/api/servers").json()["servers"][0]["online"], true);
    ask("m");
}

// Starts Vibdle with files already in its settings folder.
fn with_files(mock: &Mock, files: &[(&str, String)]) -> (Ui, std::path::PathBuf) {
    let mut command = cli();
    command.env("VIBDLE_LOCAL_BASE_URL", mock.url());
    let root = command
        .get_envs()
        .find_map(|(key, value)| (key == "VIBDLE_CONFIG_DIR").then_some(value?.to_owned()))
        .unwrap();
    let dir = std::path::PathBuf::from(root).join("local");
    std::fs::create_dir_all(&dir).unwrap();
    for (name, text) in files {
        std::fs::write(dir.join(name), text).unwrap();
    }
    (Ui::start(command, "local"), dir)
}
fn answering(text: &'static str) -> Mock {
    Mock::new(move |request| {
        if request.line.contains("/models ") {
            listing("m")
        } else {
            http("200 OK", &model_text(text))
        }
    })
}
fn work(ui: &Ui, prompt: &str) -> Vec<Value> {
    let reply = ui.post(
        "/api/work",
        json!({"model":"m","prompt":prompt,"history":[]}),
    );
    reply
        .text()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn broken_extension_files_do_not_block_other_work() {
    let mock = answering("간단한 답변");
    for (name, text) in [
        ("mcp.json", "{broken"),
        ("mcp.json", r#"{"servers":{}}"#),
        ("extensions-v1.json", "{broken"),
        (
            "extensions-v1.json",
            r#"{"revision":1,"entries":{},"later":1}"#,
        ),
    ] {
        let (ui, dir) = with_files(&mock, &[(name, text.into())]);
        let frames = work(&ui, "인사말을 써 줘");
        assert_eq!(
            frames.last().unwrap()["result"]["reply"],
            "간단한 답변",
            "{frames:?}"
        );
        let warnings = frames
            .iter()
            .find(|f| f["warnings"].is_array())
            .unwrap()
            .to_string();
        let path = json!(dir.join(name)).to_string();
        assert!(
            warnings.contains(path.trim_matches('"')) && warnings.contains("파일을 고"),
            "{warnings}"
        );
        // The list and the built-in tool stay available.
        let info = ui.get("/api/extensions");
        info.assert_success();
        assert_eq!(info.json()["tools"][0]["id"], "stats.summary");
        let view = ui.get(MANAGE);
        view.assert_success();
        assert_eq!(view.json()["settingsError"].is_string(), name != "mcp.json");
        // A new entry can be saved. The unreadable original is kept.
        let skill = json!({"id":"daily","kind":"skill","mode":"auto","source":"---\nname: daily\ndescription: 일일 보고\n---\n본문"});
        ui.post(MANAGE, json!({"action":"add","revision":0,"entry":skill}))
            .assert_success();
        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|file| std::fs::read_to_string(file.unwrap().path()).ok())
            .filter(|saved| saved == text)
            .count();
        assert_eq!(kept, 1);
        assert!(ui.get(MANAGE).json()["entries"]["daily"].is_object());
    }
}

#[test]
fn each_server_in_mcp_json_is_read_by_itself() {
    let mock = answering("답변");
    let program = env!("CARGO_BIN_EXE_vibdle");
    let good =
        json!({"type":"stdio","command":program,"args":["mcp-stats"],"allowedTools":["summary"]});
    let mut off = good.clone();
    off["disabled"] = json!(true);
    let config = json!({"mcpServers":{"good":good,"off":off,
        "unknown":{"command":program,"allowedTools":["summary"],"autoApprove":[]},
        "open":{"command":program},
        "remote":{"type":"http","url":"http://127.0.0.1:9/mcp","allowedTools":["x"]}}});
    let (ui, _) = with_files(&mock, &[("mcp.json", config.to_string())]);
    let info = ui.get("/api/extensions").json();
    let ids: Vec<_> = info["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].clone())
        .collect();
    assert_eq!(json!(ids), json!(["good.summary", "stats.summary"]));
    let warnings = info["warnings"].to_string();
    for part in ["autoApprove", "allowedTools에", "원격 서버는"] {
        assert!(warnings.contains(part), "{warnings}");
    }
    assert_eq!(info["warnings"].as_array().unwrap().len(), 3);
}

#[cfg(unix)]
#[test]
fn a_tool_server_that_does_not_start_holds_up_one_request_at_most() {
    let mock = answering("답변");
    let entry = |id: &str, mode: &str| {
        json!({"id":id,"kind":"mcp","mode":mode,"confirm":false,"allowedTools":["run"],
            "server":{"transport":"stdio","command":"/bin/sh","args":["-c","sleep 60"]}})
    };
    let store = |id: &str, mode: &str| {
        let entries = json!({"revision":1,"entries":{id:entry(id, mode)}});
        [("extensions-v1.json", entries.to_string())]
    };
    // A server for direct use only is not started for other requests.
    let (ui, _) = with_files(&mock, &store("hidden", "manual"));
    let start = Instant::now();
    let frames = work(&ui, "인사말을 써 줘");
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(frames.iter().all(|f| f["warnings"].is_null()), "{frames:?}");
    drop(ui);

    let (ui, _) = with_files(&mock, &store("slow", "auto"));
    let start = Instant::now();
    let frames = work(&ui, "인사말을 써 줘");
    assert!(start.elapsed() < Duration::from_secs(9));
    assert_eq!(frames.last().unwrap()["result"]["reply"], "답변");
    let start = Instant::now();
    let frames = work(&ui, "인사말을 써 줘");
    assert!(start.elapsed() < Duration::from_secs(3));
    let shown = json!(frames).to_string();
    assert!(shown.contains("@slow.도구이름"), "{shown}");
}

#[test]
fn remote_mcp_skips_empty_events_and_ends_its_session() {
    let (seen, methods) = mpsc::channel();
    let mock = Mock::new(move |request| {
        let verb = request.line.split(' ').next().unwrap().to_owned();
        if verb == "DELETE" {
            seen.send(request.headers["mcp-session-id"].clone())
                .unwrap();
            return http("200 OK", "");
        }
        let message = request.json();
        let result = match message["method"].as_str().unwrap() {
            "initialize" => json!({"capabilities":{"tools":{}},"protocolVersion":"2025-11-25"}),
            "tools/list" => json!({"tools":[{"name":"search","inputSchema":{"type":"object"}}]}),
            _ => return http("202 Accepted", ""),
        };
        let reply = json!({"jsonrpc":"2.0","id":message["id"],"result":result});
        // A server that supports resuming first sends an ID with empty data.
        let body = format!("id: 1\ndata:\n\nid: 2\ndata: \n\nid: 3\ndata: {reply}\n\n");
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nMcp-Session-Id: s1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    });
    let ui = Ui::start(cli(), "local");
    let server =
        json!({"transport":"http","endpoint":{"url":format!("http://{}/mcp", mock.address)}});
    let found = ui.post(MANAGE, json!({"action":"discover","server":server}));
    found.assert_success();
    assert_eq!(found.json()["tools"][0]["name"], "search");
    assert_eq!(methods.recv_timeout(TIMEOUT).unwrap(), "s1");
}

#[test]
fn reasoning_without_an_opening_tag_does_not_break_a_plan() {
    let mock = Mock::new(|request| {
        if request.line.contains("/models ") {
            return listing("m");
        }
        let body = request.json();
        let plan = json!({"tasks":[{"task":"합계 계산"},{"task":"평균 계산"}]});
        let text = if body["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("\"tasks\"")
        {
            format!("작업을 나눠야 한다.\n</think>\n\n{plan}")
        } else {
            "비공개 추론\n</think>\n\n최종 답변".to_owned()
        };
        http("200 OK", &model_text(&text))
    });
    let (ui, _) = with_files(&mock, &[]);
    let frames = work(&ui, "합계와 평균을 나눠서 계산해 줘");
    let shown = json!(frames).to_string();
    assert_eq!(
        frames.last().unwrap()["result"]["reply"],
        "최종 답변",
        "{shown}"
    );
    assert!(
        !shown.contains("비공개") && !shown.contains("think>"),
        "{shown}"
    );
}

#[test]
fn failures_before_an_answer_name_their_cause() {
    let mock = Mock::new(|request| {
        if request.line.contains("/models ") {
            return listing("m");
        }
        let text = request.json()["messages"].to_string();
        if text.contains("끊김") {
            return "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n".into();
        }
        if text.contains("빈답") {
            return http("200 OK", &model_text(""));
        }
        let limit = request.json()["max_tokens"].as_u64().unwrap();
        if limit > 4096 {
            let error = json!({"error":{"message":format!("max_tokens is too large: {limit}. This model supports at most 4096 completion tokens, whereas you provided {limit}.")}});
            return http("400 Bad Request", &error.to_string());
        }
        http("200 OK", &model_text("완료"))
    });
    let (ui, _) = with_files(&mock, &[]);
    let ask = |prompt: &str| {
        ui.post(
            "/api/chat",
            json!({"model":"m","prompt":prompt,"history":[]}),
        )
        .json()
    };
    let lost = ask("끊김");
    assert_eq!(lost["error"], "모델 응답 연결이 끊어졌습니다.");
    assert_eq!(lost["errorKind"], "connection");
    assert_eq!(ask("빈답")["errorKind"], "empty");
    assert_eq!(ask("질문")["reply"], "완료");
}

#[test]
fn model_requests_never_use_a_system_proxy() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let proxy = Mock::new(move |_| {
        seen.fetch_add(1, Ordering::SeqCst);
        http("502 Bad Gateway", "{}")
    });
    let mock = answering("답변");
    let mut command = cli();
    command.env("VIBDLE_LOCAL_BASE_URL", mock.url());
    for name in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
        command.env(name, format!("http://{}", proxy.address));
    }
    command.env_remove("NO_PROXY").env_remove("no_proxy");
    let ui = Ui::start(command, "local");
    let reply = ui.post(
        "/api/chat",
        json!({"model":"m","prompt":"질문","history":[]}),
    );
    assert_eq!(reply.json()["reply"], "답변", "{}", reply.text());
    assert_eq!(count.load(Ordering::SeqCst), 0);
}

#[test]
fn a_full_store_refuses_new_records_and_keeps_the_old_ones() {
    let mock = answering("답변");
    let entry = json!({"kind":"chat","prompt":"q","reply":"가".repeat(2_500_000)});
    let chat = |id: usize| json!({"id":format!("c{id}"),"title":"t","entries":[entry]});
    let chats: Vec<_> = (0..4)
        .map(|i| json!({"version":1,"chat":chat(i)}))
        .collect();
    let archive = json!({"activeId":null,"chats":chats}).to_string();
    assert!(archive.len() < 32 * 1024 * 1024 && archive.len() > 29_000_000);
    let text = "a".repeat(60_000);
    let items: Vec<_> = (0..279)
        .map(|i| {
            json!({"id":format!("i{i}"),"version":1,"record":
                {"kind":"memo","date":"2026-01-01","time":"","text":format!("{i} {text}")}})
        })
        .collect();
    let personal = json!(items).to_string();
    assert!(personal.len() < 16 * 1024 * 1024 && personal.len() > 16_700_000);
    let (ui, dir) = with_files(
        &mock,
        &[
            ("conversations-v1.json", archive.clone()),
            ("personal-v1.json", personal.clone()),
        ],
    );
    let full = ui.post(
        "/api/conversations",
        json!({"op":"save","version":0,"activate":true,"chat":chat(9)}),
    );
    full.assert_error(413);
    let record = json!({"kind":"memo","date":"2026-01-02","time":"","text":"b".repeat(60_000)});
    let full = ui.post("/api/personal", json!({"op":"add","record":record}));
    full.assert_error(400);
    assert!(full.text().contains("16MB"));
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
    assert!(read("conversations-v1.json") == archive);
    assert!(read("personal-v1.json") == personal);
    // Another running copy is saving at this moment.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("personal-v1.lock"))
        .unwrap();
    lock.lock().unwrap();
    let small = json!({"kind":"memo","date":"2026-01-02","time":"","text":"b"});
    let busy = ui.post("/api/personal", json!({"op":"add","record":small}));
    busy.assert_error(409);
    lock.unlock().unwrap();
    ui.post("/api/personal", json!({"op":"add","record":small}))
        .assert_success();
}

// The file vault exists only in debug builds and holds only synthetic keys.
#[cfg(all(feature = "cloud", debug_assertions))]
#[test]
fn saved_keys_survive_a_restart_and_failures_change_nothing() {
    let dir = std::env::temp_dir().join(format!("vibdle-keys-{}", getrandom::u64().unwrap()));
    std::fs::create_dir_all(&dir).unwrap();
    let start = |storage: &str| {
        let mut command = cli();
        command
            .env("VIBDLE_CONFIG_DIR", &dir)
            .env("VIBDLE_KEY_STORAGE", storage);
        Ui::start(command, "api")
    };
    let set = |ui: &Ui, body: Value| ui.post("/api/key", body);
    let source = |ui: &Ui| ui.get("/api/status").json()["providers"][1]["source"].clone();
    let ui = start("test-file");
    let saved = set(&ui, json!({"provider":"openai","key":"dummy-one"}));
    saved.assert_success();
    assert!(!saved.text().contains("dummy-one"));
    drop(ui);
    let ui = start("test-file");
    assert_eq!(source(&ui), "saved");
    assert_eq!(ui.get("/api/status").json()["keyConfigured"], true);
    // A temporary key would silently lose to the saved one at the next start.
    let temporary = set(
        &ui,
        json!({"provider":"openai","key":"dummy-two","remember":false}),
    );
    temporary.assert_error(400);
    assert!(temporary.text().contains("먼저 지워"));
    // The store fails. Nothing on screen may claim that the key changed.
    let file = dir.join("test-keys.json");
    let before = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, "locked").unwrap();
    let revision = ui.get("/api/status").json()["keyRevision"].clone();
    for key in ["dummy-three", ""] {
        set(&ui, json!({"provider":"openai","key":key})).assert_error(503);
    }
    let status = ui.get("/api/status").json();
    assert_eq!(status["keyRevision"], revision);
    assert_eq!(status["keyConfigured"], true);
    drop(ui);
    let ui = start("test-file");
    assert_eq!(
        ui.get("/api/status").json()["providers"][1]["readFailed"],
        true
    );
    std::fs::write(&file, before).unwrap();
    drop(ui);
    // The key is stored, but the last choice cannot be written.
    let ui = start("test-file");
    let choice = dir.join("openrouter/cloud-selection-v1.json");
    std::fs::remove_file(&choice).unwrap();
    std::fs::create_dir(&choice).unwrap();
    let changed = set(&ui, json!({"provider":"anthropic","key":"dummy-four"}));
    changed.assert_success();
    assert!(changed.json()["selectionError"].is_string());
    std::fs::remove_dir(&choice).unwrap();
    set(&ui, json!({"provider":"openai","key":""})).assert_success();
    drop(ui);
    let ui = start("test-file");
    assert!(source(&ui).is_null());
    drop(ui);
    // Without a store, a request to remember the key is refused.
    let ui = start("memory");
    set(
        &ui,
        json!({"provider":"openai","key":"dummy-five","remember":true}),
    )
    .assert_error(503);
    assert_eq!(ui.get("/api/status").json()["keyConfigured"], false);
    drop(ui);
    std::fs::remove_dir_all(dir).unwrap();
}
