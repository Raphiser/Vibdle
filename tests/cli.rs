use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
// Never read or write the developer's own settings, conversations or slots.
fn isolate(command: &mut Command) {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let root = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("cli-{}-{id}", std::process::id()));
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
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_vibdle"));
    cmd.env_remove("VIBDLE_LOCAL_API_KEY")
        .env_remove("RIZZ_LOCAL_API_KEY")
        .env("VIBDLE_MAX_TOKENS", "1234")
        .env("VIBDLE_AUTO_DIAGNOSE", "0")
        .env("VIBDLE_KEY_STORAGE", "memory")
        .env_remove("OPENROUTER_API_KEY")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("GEMINI_API_KEY");
    isolate(&mut cmd);
    cmd
}

#[test]
fn no_implicit_external_connection() {
    let out = cli()
        .env("OPENROUTER_API_KEY", "dummy")
        .env("VIBDLE_LOCAL_BASE_URL", "https://1.1.1.1/v1")
        .args(["ask", "test", "hello"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("사설 IP"));
}

#[test]
fn no_home_without_key_or_feature() {
    let out = cli()
        .args(["openrouter", "ask", "test", "hello"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let error = String::from_utf8_lossy(&out.stderr);
    if cfg!(feature = "cloud") {
        assert!(error.contains("OPENROUTER_API_KEY"));
    } else {
        assert!(error.contains("폐쇄망 전용"));
    }
}

fn request(socket: &TcpListener) -> (TcpStream, String, Vec<u8>) {
    socket.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let (mut stream, _) = loop {
        match socket.accept() {
            Ok(pair) => break pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "missing upstream request");
                thread::sleep(Duration::from_millis(2));
            }
            Err(e) => panic!("{e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut headers = String::new();
    while !headers.ends_with("\r\n\r\n") {
        assert!(reader.read_line(&mut headers).unwrap() > 0);
    }
    let headers = headers.to_ascii_lowercase();
    let length = headers
        .lines()
        .find_map(|line| line.strip_prefix("content-length: "))
        .map_or(0, |s| s.parse().unwrap());
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    (stream, headers, body)
}

fn respond(mut stream: TcpStream, status: &str, body: &str) {
    write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
}

fn mock(status: &'static str, body: &'static str) -> (String, thread::JoinHandle<()>) {
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let (listing, headers, _) = request(&socket);
        assert!(headers.starts_with("get /v1/models "));
        assert!(headers.contains("authorization: bearer intranet-test"));
        assert!(!headers.contains("home-key"));
        respond(listing, "404 Not Found", "{}");
        let (stream, request, bytes) = request(&socket);
        assert!(request.starts_with("post /v1/chat/completions "));
        assert!(request.contains("authorization: bearer intranet-test"));
        assert!(!request.contains("home-key"));
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["max_tokens"],
            1234
        );
        respond(stream, status, body);
    });
    (url, worker)
}

#[test]
fn local_chat_and_fail_closed_errors() {
    for (status, body, expected) in [
        (
            "200 OK",
            r#"{"choices":[{"message":{"content":"응답"},"finish_reason":"stop"}]}"#,
            "응답",
        ),
        ("401 Unauthorized", "intranet-test", "HTTP 401"),
        (
            "307 Temporary Redirect\r\nLocation: https://example.invalid",
            "secret",
            "HTTP 307",
        ),
    ] {
        let (url, worker) = mock(status, body);
        let out = cli()
            .env("VIBDLE_LOCAL_BASE_URL", url)
            .env("VIBDLE_LOCAL_API_KEY", "intranet-test")
            .env("OPENROUTER_API_KEY", "home-key")
            .args(["ask", "demo", "메시지"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert_eq!(out.status.success(), expected == "응답");
        let output = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(output.contains(expected), "{output}");
        assert!(output.contains("한도를 확인하지 못해"), "{output}");
        assert!(
            !output.contains("intranet-test")
                && !output.contains("secret")
                && !output.contains("home-key")
        );
    }
}

#[test]
fn partial_cli_reply_is_printed_with_notice() {
    let (url, worker) = mock(
        "200 OK",
        r#"{"choices":[{"message":{"content":"앞부분"},"finish_reason":"length"}]}"#,
    );
    let out = cli()
        .env("VIBDLE_LOCAL_BASE_URL", url)
        .env("VIBDLE_LOCAL_API_KEY", "intranet-test")
        .args(["ask", "demo", "안녕하세요"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("앞부분"));
    assert!(String::from_utf8_lossy(&out.stderr).contains("토큰 한도"));
}

#[test]
fn cloud_cli_selects_only_its_own_credentials() {
    for (provider, key, terms) in [
        (
            "openrouter",
            "OPENROUTER_API_KEY",
            "https://openrouter.ai/terms",
        ),
        (
            "openai",
            "OPENAI_API_KEY",
            "https://openai.com/policies/services-agreement/",
        ),
        (
            "anthropic",
            "ANTHROPIC_API_KEY",
            "https://www.anthropic.com/legal/commercial-terms",
        ),
    ] {
        let out = cli()
            .args(["api", provider, "ask", "test", "hello"])
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(!out.status.success());
        let err = String::from_utf8_lossy(&out.stderr);
        if cfg!(feature = "cloud") {
            let (notice, _) = err.split_once(key).unwrap();
            assert!(notice.contains(terms), "{err}");
            assert!(notice.contains("IP 주소"), "{err}");
            assert!(notice.contains("외부") && notice.contains("비용"), "{err}");
            assert_eq!(notice.contains("만 18세 이상"), provider == "openrouter");
        }
        assert!(
            err.contains(if cfg!(feature = "cloud") {
                key
            } else {
                "폐쇄망 전용"
            }),
            "{err}"
        );
    }
}

#[test]
fn cloud_cli_rejects_gemini_before_requesting_credentials() {
    let out = cli()
        .args(["api", "gemini", "ask", "test", "hello"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!err.is_empty());
    assert!(
        !err.contains("_API_KEY") && !err.contains("API 키"),
        "{err}"
    );
    let help = cli().arg("--help").output().unwrap();
    assert!(help.status.success());
    for text in [help.stdout, help.stderr] {
        assert!(
            !String::from_utf8_lossy(&text)
                .to_lowercase()
                .contains("gemini")
        );
    }
}

// One listing per CLI connection even for concurrent agents or repeated turns.
fn run_model(args: &[&str], input: &str, budget: u32, lengths: &[bool]) -> Vec<Value> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let mut child = cli()
        .env("VIBDLE_LOCAL_BASE_URL", url)
        .env("VIBDLE_MAX_TOKENS", budget.to_string())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let (stream, headers, _) = request(&listener);
    assert!(headers.starts_with("get /v1/models "));
    respond(
        stream,
        "200 OK",
        r#"{"data":[{"id":"demo","max_output_tokens":2048}]}"#,
    );
    let mut calls = Vec::new();
    for (index, truncated) in lengths.iter().enumerate() {
        let (stream, headers, bytes) = request(&listener);
        assert!(headers.starts_with("post /v1/chat/completions "));
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["max_tokens"], budget.min(2048));
        calls.push(body);
        let response = json!({"choices":[{"message":{"content":format!("응답{index}")},
            "finish_reason":if *truncated {"length"} else {"stop"}}]});
        respond(stream, "200 OK", &response.to_string());
    }
    drop(listener);
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(stderr.matches("생성형 AI").count(), 1, "{stderr}");
    if args[0] == "ask" {
        assert_eq!(stdout.trim(), "응답0");
    } else if args[0] == "chat" {
        assert_eq!(stdout.matches("AI 생성").count(), lengths.len());
    }
    calls
}

#[test]
fn cli_uses_the_lower_of_model_and_user_limits_and_reuses_catalog() {
    for budget in [1024, 16384] {
        run_model(&["ask", "demo", "질문"], "", budget, &[false]);
        run_model(&["work", "demo", "질문"], "", budget, &[false]);
        run_model(
            &["chat", "demo"],
            "질문\n다음\n/quit\n",
            budget,
            &[false; 2],
        );
        run_model(
            &["agents", "demo", "가", "나", "다"],
            "",
            budget,
            &[false; 3],
        );
    }
}

#[test]
fn cli_only_includes_truncated_text_for_explicit_continuation() {
    let calls = run_model(
        &["chat", "demo"],
        "첫 질문\n다음 질문\n/continue\n마지막 질문\n/quit\n",
        1024,
        &[true, true, false, false],
    );
    assert_eq!(calls[1]["messages"].as_array().unwrap().len(), 2);
    assert_eq!(calls[2]["messages"][1]["content"], "다음 질문");
    assert_eq!(calls[2]["messages"][2]["content"], "응답1");
    assert_eq!(calls[3]["messages"][1]["content"], "다음 질문");
    assert_eq!(calls[3]["messages"][2]["content"], "응답1응답2");
    assert!(!calls[3].to_string().contains("응답0"));
}

#[test]
fn cli_validates_the_entire_batch_before_contacting_the_server() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let boundary = "한".repeat(21_845) + "a";
    let oversized = boundary.clone() + "a";
    for tasks in [
        vec![],
        vec!["한"; 33],
        vec!["첫째", "  "],
        vec!["첫째", &oversized],
    ] {
        let out = cli()
            .env("VIBDLE_LOCAL_BASE_URL", &url)
            .args(["agents", "demo"])
            .args(tasks)
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("작업"));
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    let calls = run_model(&["agents", "demo", &boundary], "", 1024, &[false]);
    assert_eq!(calls[0]["messages"][1]["content"], boundary);
    let mut args = vec!["agents", "demo"];
    args.extend(["작업"; 32]);
    run_model(&args, "", 1024, &[false; 32]);
}

#[test]
fn help_and_version_are_printed_to_the_standard_output() {
    let edition = if cfg!(feature = "cloud") {
        "API"
    } else {
        "Local"
    };
    let out = cli().arg("--version").output().unwrap();
    assert!(out.status.success() && out.stderr.is_empty());
    assert_eq!(
        String::from_utf8(out.stdout).unwrap().trim(),
        format!("vibdle {} ({edition})", env!("CARGO_PKG_VERSION"))
    );
    let out = cli().arg("--help").output().unwrap();
    let help = String::from_utf8(out.stdout).unwrap();
    for part in ["--open", "agents", "VIBDLE_CONFIG_DIR", "예시"] {
        assert!(help.contains(part), "{part}");
    }
    assert_eq!(help.contains("vibdle api"), cfg!(feature = "cloud"));
    let out = cli().arg("unknown").output().unwrap();
    assert!(!out.status.success());
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(
        error.contains("unknown") && error.contains("--help"),
        "{error}"
    );
}

#[cfg(unix)]
#[test]
fn unreadable_arguments_and_closed_pipes_do_not_crash() {
    use std::os::unix::ffi::OsStrExt;
    let out = cli()
        .args(["ask", "demo"])
        .arg(std::ffi::OsStr::from_bytes(b"\xb0\xa1"))
        .output()
        .unwrap();
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(!out.status.success() && error.contains("UTF-8"), "{error}");
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let out = cli().arg("--help").stdout(writer).output().unwrap();
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(
        out.status.success() && !error.contains("panicked"),
        "{error}"
    );
}

#[test]
fn chat_skips_empty_lines_and_keeps_mistyped_commands_local() {
    let input = "\n첫 질문\n\n/hepl\n/help\n/continue\n/etc/hosts 설명\n";
    let calls = run_model(&["chat", "demo"], input, 1024, &[false, false]);
    assert_eq!(calls[0]["messages"][1]["content"], "첫 질문");
    let last = calls[1]["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(last["content"], "/etc/hosts 설명");
}

#[test]
fn a_failed_task_does_not_hide_the_others_but_fails_the_run() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (stream, _, _) = request(&listener);
        respond(stream, "200 OK", r#"{"data":[{"id":"demo"}]}"#);
        for _ in 0..2 {
            let (stream, _, body) = request(&listener);
            if String::from_utf8_lossy(&body).contains("bad") {
                respond(stream, "401 Unauthorized", "{}");
            } else {
                respond(
                    stream,
                    "200 OK",
                    r#"{"choices":[{"message":{"content":"done"},"finish_reason":"stop"}]}"#,
                );
            }
        }
    });
    let out = cli()
        .env("VIBDLE_LOCAL_BASE_URL", url)
        .args(["agents", "demo", "good", "bad"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("[1] done"));
    let error = String::from_utf8_lossy(&out.stderr);
    assert!(
        error.contains("[2] ") && error.contains("1개 작업 실패"),
        "{error}"
    );
}

#[test]
fn the_language_setting_is_checked_and_applied() {
    let out = cli()
        .env("VIBDLE_LANGUAGE", "fr")
        .env("VIBDLE_LOCAL_BASE_URL", "http://127.0.0.1:9/v1")
        .args(["ask", "demo", "안녕"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("ko-en"));

    let instruction = |language: &str| {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (stream, _, _) = request(&listener);
            respond(stream, "200 OK", r#"{"data":[{"id":"demo"}]}"#);
            let (stream, _, body) = request(&listener);
            let reply = r#"{"choices":[{"message":{"content":"응답"},"finish_reason":"stop"}]}"#;
            respond(stream, "200 OK", reply);
            serde_json::from_slice::<Value>(&body).unwrap()["messages"][0]["content"].clone()
        });
        let out = cli()
            .env("VIBDLE_LANGUAGE", language)
            .env("VIBDLE_LOCAL_BASE_URL", url)
            .args(["ask", "demo", "안녕을 일본어로 번역해 줘"])
            .output()
            .unwrap();
        assert!(out.status.success());
        server.join().unwrap()
    };
    assert_ne!(instruction("auto"), instruction("ko-en"));
}

#[test]
fn seventeen_extension_servers_are_left_out_with_a_reason() {
    let list = |count: usize| {
        let mut command = cli();
        let root = command
            .get_envs()
            .find_map(|(key, value)| (key == "VIBDLE_CONFIG_DIR").then_some(value?.to_owned()))
            .unwrap();
        let folder = std::path::PathBuf::from(root).join("local");
        std::fs::create_dir_all(&folder).unwrap();
        let servers = (0..count)
            .map(|i| {
                (
                    format!("s{i}"),
                    json!({"command":"vibdle-no-such-program","allowedTools":["run"]}),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        let config = json!({"mcpServers":servers});
        std::fs::write(folder.join("mcp.json"), config.to_string()).unwrap();
        command.arg("extensions").output().unwrap()
    };
    for (count, refused) in [(16, false), (17, true)] {
        let out = list(count);
        assert!(out.status.success());
        let info: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(info["warnings"].to_string().contains("16개까지"), refused);
        // The rest of the extensions keep working.
        assert_eq!(info["tools"][0]["id"], "stats.summary");
    }
}

fn settings_folder(command: &Command) -> std::path::PathBuf {
    let root = command
        .get_envs()
        .find_map(|(key, value)| (key == "VIBDLE_CONFIG_DIR").then_some(value?.to_owned()))
        .unwrap();
    let folder = std::path::PathBuf::from(root).join("local");
    std::fs::create_dir_all(&folder).unwrap();
    folder
}
// Runs a command while a model server gives these answers in order.
fn run_with(command: &mut Command, replies: Vec<String>) -> std::process::Output {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (stream, _, _) = request(&listener);
        respond(stream, "200 OK", r#"{"data":[{"id":"demo"}]}"#);
        for text in replies {
            let (stream, _, _) = request(&listener);
            let reply = json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}]});
            respond(stream, "200 OK", &reply.to_string());
        }
    });
    let out = command.env("VIBDLE_LOCAL_BASE_URL", url).output().unwrap();
    server.join().unwrap();
    out
}

#[test]
fn a_damaged_model_record_does_not_stop_the_command_line() {
    for damaged in ["{broken", "[]"] {
        let mut command = cli();
        let file = settings_folder(&command).join("model-state-v1.json");
        std::fs::write(&file, damaged).unwrap();
        let out = run_with(command.args(["ask", "demo", "질문"]), vec!["응답".into()]);
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{error}");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "응답");
        assert!(
            error.contains(file.to_str().unwrap()) && error.contains("다른 이름으로 옮긴"),
            "{error}"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), damaged);
    }
}

#[test]
fn tools_that_need_approval_do_not_run_from_the_command_line() {
    let tool = TcpListener::bind("127.0.0.1:0").unwrap();
    tool.set_nonblocking(true).unwrap();
    let mut command = cli();
    let entry = json!({"kind":"rest","id":"counts","mode":"auto","confirm":false,"method":"POST",
        "description":"등록","endpoint":{"url":format!("http://{}/counts", tool.local_addr().unwrap())},
        "schema":{"type":"object","properties":{},"additionalProperties":false}});
    std::fs::write(
        settings_folder(&command).join("extensions-v1.json"),
        json!({"revision":1,"entries":{"counts":entry}}).to_string(),
    )
    .unwrap();
    let plan = json!({"tasks":[{"task":"등록","tool":"rest.counts","arguments":{}}]});
    let out = run_with(
        command.args(["work", "demo", "등록해 줘"]),
        vec![plan.to_string()],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("승인이 필요한 도구"));
    assert_eq!(
        tool.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn deep_review_ends_with_a_plain_verdict() {
    for (verdict, expected) in [
        (
            json!({"status":"BLOCKED","finding":"근거 부족","source":"request","quote":"질문"}),
            "검토 결과: 보류 · 이유: 근거 부족 · 이 답변은 확인되지 않았습니다",
        ),
        (
            json!({"status":"PASS","finding":"확인","source":"request","quote":"질문"}),
            "검토 결과: 확인됨",
        ),
    ] {
        let plan = json!({"tasks":[{"task":"정리"}],"review":true}).to_string();
        let report = json!({"status":"PASS","reply":"초안","evidence":"질문"}).to_string();
        let mut command = cli();
        let out = run_with(
            command.args(["deep", "demo", "질문"]),
            vec![plan, report, "답변".into(), verdict.to_string()],
        );
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{error}");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "답변");
        assert!(error.contains(expected), "{error}");
        assert!(error.contains("작업 1 · 완료"), "{error}");
        assert_eq!(error.matches("독립 리뷰").count(), 1, "{error}");
        for raw in ["BLOCKED", "PASS", "\"running\"", "[1]"] {
            assert!(!error.contains(raw), "{raw}: {error}");
        }
    }
}

#[test]
fn failures_on_the_command_line_say_what_to_change() {
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let run = |url: &str, args: &[&str]| {
        let out = cli()
            .env("VIBDLE_LOCAL_BASE_URL", url)
            .args(args)
            .output()
            .unwrap();
        assert!(!out.status.success());
        String::from_utf8(out.stderr).unwrap()
    };
    let url = format!("http://127.0.0.1:{port}/v1");
    for args in [&["models"][..], &["ask", "demo", "질문"]] {
        let error = run(&url, args);
        assert!(
            error.contains(&url) && error.contains("VIBDLE_LOCAL_BASE_URL"),
            "{error}"
        );
    }
    for (address, expected) in [
        ("http://127.0.0.1:9", "주소 끝에 /v1을 붙여 주세요."),
        ("http://user:hidden@127.0.0.1:9/v1", "비밀번호를 빼 주세요"),
        (
            "http://127.0.0.1:9/v1?token=hidden",
            "뒤의 내용을 빼 주세요",
        ),
        ("127.0.0.1:9/v1", "http://"),
    ] {
        let error = run(address, &["models"]);
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains("hidden"), "{error}");
    }
    let error = run(&url, &["ask", "--model", "demo", "질문"]);
    assert!(
        error.contains("--model 옵션은 없습니다") && error.contains("vibdle ask 모델ID"),
        "{error}"
    );
    let mut command = cli();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (stream, _, _) = request(&listener);
        respond(stream, "200 OK", r#"{"data":[{"id":"demo"}]}"#);
        let (stream, _, _) = request(&listener);
        let reply = r#"{"choices":[{"message":{"content":"앞"},"finish_reason":"length"}]}"#;
        respond(stream, "200 OK", reply);
    });
    let out = command
        .env("VIBDLE_LOCAL_BASE_URL", url)
        .args(["ask", "demo", "질문"])
        .output()
        .unwrap();
    server.join().unwrap();
    let error = String::from_utf8_lossy(&out.stderr);
    assert!(
        error.contains("VIBDLE_MAX_TOKENS") && !error.contains("/continue"),
        "{error}"
    );
}

// A signal reaches only Vibdle, because tools run in their own process groups.
// Not SIGINT here: a test run in the background inherits it as ignored.
#[cfg(unix)]
#[test]
fn stopping_vibdle_stops_a_running_tool() {
    let mut command = cli();
    let folder = settings_folder(&command);
    let mark = folder.join("child");
    let hello = json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}}}});
    let list = json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"run","inputSchema":{"type":"object"}}]}});
    let script = format!(
        "read a; echo '{hello}'; read a; read a; echo '{list}'; read a; sleep 60 & echo $! > '{0}.tmp'; mv '{0}.tmp' '{0}'; wait",
        mark.display()
    );
    let config = json!({"mcpServers":{"slow":{"command":"/bin/sh","args":["-c",script],"allowedTools":["run"]}}});
    std::fs::write(folder.join("mcp.json"), config.to_string()).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut child = command
        .env(
            "VIBDLE_LOCAL_BASE_URL",
            format!("http://{}/v1", listener.local_addr().unwrap()),
        )
        .args(["work", "demo", "실행해 줘"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let (stream, _, _) = request(&listener);
    respond(stream, "200 OK", r#"{"data":[{"id":"demo"}]}"#);
    let (stream, _, _) = request(&listener);
    let plan = json!({"tasks":[{"task":"실행","tool":"slow.run","arguments":{}}]}).to_string();
    let reply = json!({"choices":[{"message":{"content":plan},"finish_reason":"stop"}]});
    respond(stream, "200 OK", &reply.to_string());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !mark.exists() {
        assert!(Instant::now() < deadline, "the tool did not start");
        thread::sleep(Duration::from_millis(10));
    }
    let tool = std::fs::read_to_string(&mark).unwrap();
    let signal = |name: &str, id: &str| {
        Command::new("/bin/kill")
            .args([name, id.trim()])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    };
    assert!(signal("-0", &tool));
    assert!(signal("-TERM", &child.id().to_string()));
    let status = child.wait().unwrap();
    assert_eq!(
        std::os::unix::process::ExitStatusExt::signal(&status),
        Some(15)
    );
    let gone = (0..100).any(|_| {
        thread::sleep(Duration::from_millis(20));
        !signal("-0", &tool)
    });
    if !gone {
        signal("-KILL", &tool);
    }
    assert!(gone, "the tool is still running");
}
