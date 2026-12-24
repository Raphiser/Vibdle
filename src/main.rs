// The reader of a pipe, such as `head`, may stop early. That is not a crash.
macro_rules! println {
    ($($text:tt)*) => { $crate::print_line(&format!($($text)*)) };
}
macro_rules! eprintln {
    ($($text:tt)*) => { $crate::print_notice(&format!($($text)*)) };
}
fn print_line(text: &str) {
    if writeln!(io::stdout().lock(), "{text}").is_err() {
        std::process::exit(0);
    }
}
fn print_notice(text: &str) {
    let _ = writeln!(io::stderr().lock(), "{text}");
}

mod agents;
mod app_env;
#[cfg(feature = "cloud")]
mod cloud_selection;
mod completion;
#[cfg(feature = "cloud")]
mod credentials;
mod extensions;
mod failure;
mod harness;
mod language;
mod mcp;
mod model_state;
mod optimization;
mod provider;
mod routing;
mod terminal;
mod tokens;
mod transport;
mod ui;
mod work;

#[cfg(feature = "cloud")]
use provider::{Cloud, Provider};
use routing::Router;
use serde_json::json;
use std::{
    env,
    io::{self, IsTerminal, Write},
    process::ExitCode,
};

type Result<T> = std::result::Result<T, String>;

use terminal::ask as input;

// The address that a single local server was looked for at. A failure in the
// terminal names it, because there is no settings screen to look at.
static LOCAL_ADDRESS: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn explain(error: String) -> String {
    match LOCAL_ADDRESS.get() {
        Some(address)
            if matches!(
                failure::kind(&error),
                "refused" | "dns" | "tls" | "timeout" | "connection"
            ) =>
        {
            format!(
                "{error}\n연결한 주소 · {address}\n다른 서버를 쓰려면 VIBDLE_LOCAL_BASE_URL에 주소를 지정하세요. 예: http://10.0.0.5:8000/v1"
            )
        }
        _ => error,
    }
}

// Words such as "/help 저장" are a command with something extra, not a question.
fn mistyped_command(line: &str) -> bool {
    const NAMES: [&str; 9] = [
        "help", "quit", "exit", "clear", "history", "resume", "continue", "diagnose", "probe",
    ];
    let Some(rest) = line.strip_prefix('/') else {
        return false;
    };
    let name = rest.split_whitespace().next().unwrap_or_default();
    line != "/continue"
        && (rest.is_empty()
            || rest.chars().all(|c| c.is_ascii_alphabetic())
            || NAMES.contains(&name.to_ascii_lowercase().as_str()))
}

fn review_name(status: &serde_json::Value) -> &'static str {
    match status.as_str() {
        Some("PASS") => "확인됨",
        Some("ISSUES") => "문제 발견",
        _ => "보류",
    }
}
fn report_progress(event: &serde_json::Value) {
    if let Some(review) = event.get("review") {
        // The stage was already shown when this review began.
        let finding = review["finding"].as_str().unwrap_or_default();
        eprintln!("검토 · {} · {finding}", review_name(&review["status"]));
        return;
    }
    for warning in event["warnings"].as_array().into_iter().flatten() {
        eprintln!("확장 안내 · {}", warning.as_str().unwrap_or_default());
    }
    if let Some(stage) = event["stage"].as_str() {
        eprintln!("{stage}");
    }
    if let Some(index) = event["index"].as_u64() {
        let state = match event["state"].as_str() {
            Some("running") => "실행 중",
            Some("done") => "완료",
            Some("truncated") => "출력 한도에서 멈춤",
            Some("skipped") => "건너뜀",
            Some("queued") => "대기",
            _ => "실패",
        };
        eprintln!("작업 {} · {state}", index + 1);
    }
}
fn report_verdict(result: &serde_json::Value) {
    let Some(last) = result["reviews"].as_array().and_then(|rows| rows.last()) else {
        return;
    };
    let review = &last["review"];
    let name = review_name(&review["status"]);
    if review["status"] == "PASS" {
        eprintln!("검토 결과: {name}");
    } else {
        eprintln!(
            "검토 결과: {name} · 이유: {} · 이 답변은 확인되지 않았습니다. 원문과 대조하세요.",
            review["finding"].as_str().unwrap_or("알 수 없음")
        );
    }
}

fn choose_model(provider: &Router, prefer_qwen: bool) -> Result<String> {
    let models = provider.models()?;
    let mut listed: Vec<_> = models
        .iter()
        .filter(|id| prefer_qwen && id.to_lowercase().contains("qwen"))
        .collect();
    if listed.is_empty() {
        listed = models.iter().take(12).collect();
    }
    let show = |list: &[&String]| {
        for (index, id) in list.iter().enumerate() {
            eprintln!("  {}. {id}", index + 1);
        }
    };
    eprintln!("모델 후보 · 번호나 모델 ID를 입력하세요. 전체 목록은 /models");
    show(&listed);
    let mut unlisted = String::new();
    loop {
        let line = match input("모델 번호 또는 ID > ") {
            Err(error) if error == terminal::NOT_UTF8 => {
                eprintln!("{error}");
                continue;
            }
            other => other?.unwrap_or_default(),
        };
        if line.is_empty() || models.contains(&line) {
            return Ok(line);
        }
        if line == "/models" {
            listed = models.iter().collect();
            show(&listed);
            continue;
        }
        if let Ok(number) = line.parse::<usize>() {
            if let Some(id) = number.checked_sub(1).and_then(|i| listed.get(i)) {
                return Ok((*id).clone());
            }
            eprintln!("1부터 {}까지의 번호를 입력하세요.", listed.len());
            continue;
        }
        // A provider may accept a model that its listing leaves out.
        if line == unlisted {
            return Ok(line);
        }
        eprintln!(
            "목록에 없는 모델입니다: {line} · 철자를 확인하세요. 그대로 쓰려면 한 번 더 입력하세요."
        );
        unlisted = line;
    }
}

const EDITION: &str = if cfg!(feature = "cloud") {
    "API"
} else {
    "Local"
};
const CHAT_HELP: &str = "명령 · /help 도움말 · /continue 끊긴 답변 이어쓰기 · /clear 새 대화 · /history 이전 대화 · /resume 번호 · /diagnose 종합 진단 · /probe 도구 진단 · /quit 종료";

fn usage() -> String {
    let mut text = format!(
        "Vibdle by Raphiser · v{} · {EDITION}

사용법
  vibdle [local] ui [--open]        웹 화면 실행 (--open: 브라우저 자동 열기)
  vibdle [local] 명령 [인수]        내부 모델 서버로 실행
",
        env!("CARGO_PKG_VERSION")
    );
    if cfg!(feature = "cloud") {
        text.push_str(
            "  vibdle api [제공사] 명령 [인수]   Vibdle API로 실행. 제공사는 openrouter, openai, anthropic
  vibdle api ui [--open]            Vibdle API 웹 화면 실행
",
        );
    }
    text.push_str(
        "
명령
  models                            사용할 수 있는 모델 목록
  chat [모델]                       대화. 대화 중 /help로 명령 확인
  ask 모델 질문                     질문 하나에 답변
  work 모델 업무                    필요한 도구와 스킬을 골라 업무 처리
  deep 모델 업무                    결과를 다시 검토하며 처리
  agents 모델 작업1 작업2 …         여러 작업을 동시에 처리 (최대 32개)
  extensions                        등록된 스킬과 도구 확인
  probe 모델                        도구 호출 확인
  diagnose 모델                     모델 종합 진단
  --help, --version                 도움말, 버전

예시
  vibdle ui --open
  vibdle ask 모델ID \"회의 안내문을 써 줘\"

환경 변수
  VIBDLE_LOCAL_BASE_URL             내부 모델 서버 주소 (기본 http://127.0.0.1:8000/v1)
  VIBDLE_MAX_TOKENS                 최대 출력 토큰
  VIBDLE_CONFIG_DIR                 설정과 대화를 저장할 폴더 (기본 ~/.vibdle)",
    );
    text
}

// An explicit CLI environment overrides the saved account for this run.
#[cfg(feature = "cloud")]
fn known_key(
    environment: Option<String>,
    vault: Option<&dyn credentials::Vault>,
    service: Cloud,
) -> Result<Option<String>> {
    let (None, Some(store)) = (&environment, vault) else {
        return Ok(environment);
    };
    credentials::read(store, service).map_err(|()| {
        format!(
            "{}에서 API 키를 읽지 못했습니다. 접근 권한을 확인하세요.",
            store.name()
        )
    })
}

#[cfg(feature = "cloud")]
fn cloud_client(service: Cloud, list_only: bool) -> Result<Provider> {
    let terms = match service {
        Cloud::OpenRouter => "https://openrouter.ai/terms",
        Cloud::OpenAI => "https://openai.com/policies/services-agreement/",
        Cloud::Anthropic => "https://www.anthropic.com/legal/commercial-terms",
    };
    eprintln!("Vibdle API · {} · 이용약관 {terms}", service.name());
    if service == Cloud::OpenRouter {
        eprintln!(
            "OpenRouter는 만 18세 이상만 이용할 수 있습니다. 모델 제공사의 약관도 확인하세요."
        );
    }
    eprintln!(
        "외부 연결 시 IP 주소 등 접속 정보가 전송됩니다. 연결 주소 {}",
        service.base()
    );
    if list_only && service == Cloud::OpenRouter {
        eprintln!("API 키 없이 공개 모델 목록만 조회합니다.");
        return service.connect(None);
    }
    if !list_only {
        eprintln!(
            "모델 호출 시 질문과 대화 맥락이 외부로 전송될 수 있고 비용이 발생할 수 있습니다. 공개 자료만 사용하세요."
        );
    }
    let environment = service.environment_key();
    let vault = environment.is_none().then(credentials::open).flatten();
    if let Some(key) = known_key(environment, vault.as_deref(), service)? {
        return service.connect(Some(key));
    }
    if !io::stdin().is_terminal() {
        return Err(format!("{}가 필요합니다.", service.env()));
    }
    if let Some(store) = vault.as_deref() {
        eprintln!("입력한 키는 이 기기의 {}에 저장합니다.", store.name());
    } else {
        eprintln!("입력한 키는 이번 실행에서만 사용합니다.");
    }
    let key = rpassword::prompt_password(format!("{} API 키 (숨김 입력) > ", service.name()))
        .map_err(|_| "API 키 입력 실패")?;
    let key = key.trim();
    if !Cloud::valid_key(key) {
        return Err("API 키를 확인하세요.".into());
    }
    let provider = service.connect(Some(key.to_owned()))?;
    if let Some(store) = vault.as_deref()
        && store.save(service, key).is_err()
    {
        eprintln!(
            "{}에 저장하지 못했습니다. 이번 실행에서만 사용합니다.",
            store.name()
        );
    }
    Ok(provider)
}

fn run() -> Result<()> {
    let args = env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| "인수를 읽을 수 없습니다. UTF-8로 입력했는지 확인하세요.")?;
    let mut args = args.into_iter().peekable();
    let connection = match args.peek().map(String::as_str) {
        Some("api" | "cloud") => {
            args.next();
            match args.peek().map(String::as_str) {
                Some("openrouter" | "openai" | "anthropic") => args.next().unwrap(),
                _ => "api".into(),
            }
        }
        Some("local" | "openrouter") => args.next().unwrap(),
        _ => "local".into(),
    };
    let profile = if connection == "local" {
        "local"
    } else {
        "openrouter"
    }
    .to_owned();
    let command = args.next().unwrap_or_else(|| {
        if profile == "openrouter" {
            "chat"
        } else {
            "help"
        }
        .into()
    });
    #[cfg(not(feature = "cloud"))]
    if profile != "local" {
        return Err("폐쇄망 전용 빌드에서 외부 연결은 비활성화되어 있습니다.".into());
    }
    if matches!(command.as_str(), "--help" | "-h" | "help") {
        println!("{}", usage());
        return Ok(());
    }
    if matches!(command.as_str(), "--version" | "-V" | "version") {
        println!("vibdle {} ({EDITION})", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if command == "mcp-stats" {
        return mcp::serve();
    }
    if command == "extensions" {
        println!(
            "{}",
            extensions::Registry::load(&profile, None, &|| Ok(()))?.info()
        );
        return Ok(());
    }
    if command == "ui" {
        let open = match args.next().as_deref() {
            None => false,
            Some("--open") if args.next().is_none() => true,
            _ => return Err("사용법: vibdle [local|api] ui [--open]".into()),
        };
        return ui::serve(&connection, open);
    }
    if !matches!(
        command.as_str(),
        "chat" | "ask" | "work" | "deep" | "models" | "probe" | "diagnose" | "agents"
    ) {
        return Err(format!(
            "알 수 없는 명령입니다: {command} · vibdle --help 로 사용법을 확인하세요."
        ));
    }
    if matches!(
        command.as_str(),
        "chat" | "ask" | "work" | "deep" | "agents"
    ) {
        eprintln!("생성형 AI가 답변을 작성합니다. 중요한 내용은 원문과 대조하세요.");
    }
    // Interactive API chat shares the launcher's preference. Keep the
    // destination of noninteractive scripts independent of UI selections.
    #[cfg(feature = "cloud")]
    let mut chat_history =
        (command == "chat" && profile == "openrouter" && io::stdin().is_terminal())
            .then(cloud_selection::History::open);
    #[cfg(feature = "cloud")]
    let service = match connection.as_str() {
        "local" => None,
        "api" => Some(match &chat_history {
            Some(history) => history.provider().ok_or(
                "이전 API 제공사를 지원하지 않습니다. api 뒤에 openrouter, openai 또는 anthropic을 지정하세요.",
            )?,
            None => Cloud::default(),
        }),
        name => Cloud::parse(name),
    };
    let provider = match profile.as_str() {
        #[cfg(feature = "cloud")]
        "openrouter" => Router::single(cloud_client(
            service.ok_or("지원하지 않는 서비스입니다.")?,
            command == "models",
        )?),
        "local" => {
            let router = Router::local()?;
            if !router.pooled() {
                let _ = LOCAL_ADDRESS.set(router.endpoint().trim_end_matches('/').to_owned());
            }
            router
        }
        _ => return Err("지원하지 않는 연결입니다.".into()),
    };
    if command == "models" {
        for id in provider.models()? {
            println!("{id}");
        }
        return Ok(());
    }
    #[cfg(feature = "cloud")]
    let saved_model = chat_history
        .as_ref()
        .zip(service)
        .and_then(|(h, service)| h.model(service));
    let model = match args.next() {
        Some(option) if option.starts_with('-') => {
            return Err(format!(
                "{option} 옵션은 없습니다. 모델 ID를 바로 적으세요. 예: vibdle {command} 모델ID{}",
                if command == "chat" { "" } else { " \"요청\"" }
            ));
        }
        Some(id) => id,
        #[cfg(feature = "cloud")]
        None if let Some(choice) = saved_model => {
            eprintln!("이전 모델 · {}", choice.id);
            choice.id.clone()
        }
        None if command == "chat" && io::stdin().is_terminal() => {
            #[cfg(feature = "cloud")]
            let prefer_qwen = matches!(service, None | Some(Cloud::OpenRouter));
            #[cfg(not(feature = "cloud"))]
            let prefer_qwen = true;
            choose_model(&provider, prefer_qwen)?
        }
        _ => {
            return Err(format!(
                "모델 ID가 필요합니다. vibdle models로 목록을 확인하세요. 예: vibdle {command} 모델ID"
            ));
        }
    };
    if model.trim().is_empty() {
        return Err("모델 ID가 비어 있습니다.".into());
    }
    #[cfg(feature = "cloud")]
    if let (Some(history), Some(service)) = (chat_history.as_mut(), service) {
        let manual = history
            .model(service)
            .is_none_or(|saved| saved.id != model || saved.manual);
        let selected = cloud_selection::Model {
            id: model.clone(),
            manual,
        };
        if !selected.valid() {
            return Err("모델 ID를 확인하세요.".into());
        }
        if let Err(error) = history.remember(service, Some(selected)) {
            eprintln!("{error}");
        }
    }
    let provider = std::sync::Arc::new(provider);
    let unverified = std::sync::Once::new();
    let generate = |history: &[serde_json::Value],
                    prompt: &str,
                    requested: &str|
     -> Result<(String, String, bool)> {
        use model_state::Mode;
        let mode = match command.as_str() {
            "work" => Mode::Work,
            "deep" => Mode::Deep,
            "agents" => Mode::Agents,
            _ => Mode::Chat,
        };
        let first_use = if command == "chat" {
            optimization::FirstUse::new(&profile, &provider, &|| Ok(()))
        } else {
            None
        };
        let dispatch = model_state::Dispatch {
            live_settings: true,
            first_use: first_use.as_ref(),
            router: &provider,
            profile: &profile,
            requested,
            cli: true,
            common: model_state::Settings {
                mode,
                language: language::Options::default(),
                preferences: model_state::Preferences {
                    max_tokens: tokens::DEFAULT,
                    stream: false,
                    auto: false,
                },
            },
        };
        let assignment = dispatch.assign()?;
        if assignment.route.limits.output.is_none() {
            unverified.call_once(|| {
                eprintln!("모델의 최대 출력 한도를 확인하지 못해 설정한 한도를 사용합니다.");
            });
        }
        if let Some(info) = &assignment.route.info {
            eprintln!(
                "{} · {} · 출력 한도 {}",
                info["server"],
                info["model"],
                assignment
                    .route
                    .limits
                    .cap_output(assignment.settings.preferences.max_tokens)
            );
        }
        let engine = assignment.engine(prompt, history, &|| Ok(()));
        let mode = assignment.settings.mode.main();
        let result = if mode == work::Mode::Basic || prompt == tokens::CONTINUE {
            engine.answer(history, prompt, false, &mut |_| Ok(()))?
        } else {
            engine.run(history, prompt, mode, false, &mut |event| {
                report_progress(&event);
                Ok(())
            })?
        };
        let text = result["reply"].as_str().unwrap_or_default();
        if result["truncated"] == true {
            eprintln!(
                "출력 토큰 한도에 도달했습니다. {}",
                if command == "chat" {
                    "/continue 로 이어갈 수 있습니다."
                } else {
                    "VIBDLE_MAX_TOKENS 값을 높이면 더 긴 답변을 받을 수 있습니다."
                }
            );
        }
        if text.trim().is_empty() {
            return Err("답변을 쓰기 전에 출력 토큰 한도에 도달했습니다. VIBDLE_MAX_TOKENS 값을 높여 다시 요청하세요.".into());
        }
        report_verdict(&result);
        Ok((
            text.to_owned(),
            assignment.route.model.clone(),
            result["truncated"] == true,
        ))
    };
    let check = || {
        if provider.pooled() && routing::is_auto(&model) {
            return Err("진단할 모델 ID를 직접 선택하세요.".into());
        }
        let route = provider.route(&model, provider.model_limits(&model))?;
        harness::probe(&route.model, route.limits.cap_output(2048), |body| {
            route.provider().probe_message(body)
        })?;
        println!("도구 왕복 검증 통과 · 호출 1회와 결과 일치 확인");
        Ok::<(), String>(())
    };
    let diagnose = || {
        if provider.pooled() && routing::is_auto(&model) {
            return Err("진단할 모델 ID를 직접 선택하세요.".into());
        }
        let route = provider.route(&model, Default::default())?;
        let mut report =
            work::diagnostics::run(route.provider(), &profile, &model, &|| true, |catalog| {
                provider.remember_catalog(catalog)
            })?;
        route.annotate(&mut report);
        model_state::remember(&profile, &provider, &mut report);
        println!("{report:#}");
        Ok::<(), String>(())
    };
    match command.as_str() {
        "diagnose" => diagnose(),
        "probe" => check(),
        "agents" => {
            let tasks: Vec<_> = args.collect();
            agents::validate_batch(&tasks)?;
            let results = agents::run(&tasks, |task| {
                let _permit = agents::permit(|| Ok(()))?;
                generate(&[], task, &model).map(|(text, _, _)| text)
            });
            let mut failed = 0;
            for (index, result) in results.into_iter().enumerate() {
                match result {
                    Ok(text) => println!("[{}] {text}", index + 1),
                    Err(error) => {
                        failed += 1;
                        eprintln!("[{}] {}", index + 1, explain(error));
                    }
                }
            }
            if failed == 0 {
                Ok(())
            } else {
                Err(format!("{failed}개 작업 실패"))
            }
        }
        "work" | "deep" | "ask" => {
            let prompt = args.collect::<Vec<_>>().join(" ");
            if prompt.trim().is_empty() {
                return Err("요청을 입력하세요.".into());
            }
            println!("{}", generate(&[], &prompt, &model)?.0);
            Ok(())
        }
        _ => {
            eprintln!("대화 시작 · /help 도움말 · /quit 또는 Ctrl+D 종료");
            let mut archive = io::stdin()
                .is_terminal()
                .then(ui::conversations::Terminal::default);
            if archive.is_some() {
                eprintln!(
                    "이 기기에 대화 자동 저장 · /history 이전 대화 · /resume 번호로 이어서 대화"
                );
            }
            let mut history = ui::conversations::TerminalHistory::default();
            loop {
                let prompt = match input("나 > ") {
                    Ok(Some(prompt)) => prompt,
                    Ok(None) => break,
                    // Scripts still stop with a failure exit code.
                    Err(error) if archive.is_some() && error == terminal::NOT_UTF8 => {
                        eprintln!("{error}");
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                match prompt.as_str() {
                    "" => continue,
                    "/quit" | "/exit" => break,
                    "/help" => {
                        eprintln!("{CHAT_HELP}");
                        continue;
                    }
                    "/history" if archive.is_some() => {
                        if let Err(e) = archive.as_mut().unwrap().list(&profile) {
                            eprintln!("{e}");
                        }
                        continue;
                    }
                    cmd if archive.is_some()
                        && (cmd == "/resume" || cmd.starts_with("/resume ")) =>
                    {
                        match archive.as_mut().unwrap().resume(&profile, &cmd[7..]) {
                            Ok(turns) => history = turns,
                            Err(e) => eprintln!("{e}"),
                        }
                        continue;
                    }
                    "/clear" => {
                        if let Some(store) = &mut archive {
                            *store = Default::default();
                        }
                        history = Default::default();
                        continue;
                    }
                    "/diagnose" => {
                        if let Err(e) = diagnose() {
                            eprintln!("{e}");
                        }
                        continue;
                    }
                    "/probe" => {
                        if let Err(e) = check() {
                            eprintln!("{e}");
                        }
                        continue;
                    }
                    // A mistyped command must not be sent to the model. A path
                    // or a sentence that starts with a slash is still a question.
                    cmd if mistyped_command(cmd) => {
                        eprintln!("사용할 수 없는 명령입니다: {cmd} · 모델에 보내지 않았습니다.");
                        eprintln!("{CHAT_HELP}");
                        continue;
                    }
                    _ => {}
                }
                let continuing = prompt == "/continue";
                let (prompt, reply, assigned, truncated) = if continuing {
                    let Some(pending) = history.pending.as_ref() else {
                        eprintln!("이어서 생성할 답변이 없습니다.");
                        continue;
                    };
                    if pending.restored {
                        // The CLI startup model may differ from the model that
                        // produced this text. Never silently stitch two models.
                        if !model_state::valid_model_id(&pending.model)
                            || routing::is_auto(&pending.model)
                        {
                            eprintln!("원래 모델을 확인할 수 없어 이어쓰기를 보류했습니다.");
                            continue;
                        }
                        match provider.models() {
                            Ok(models) if models.contains(&pending.model) => {}
                            Ok(_) => {
                                eprintln!(
                                    "원래 모델 {}을 찾을 수 없어 이어쓰기를 보류했습니다.",
                                    pending.model
                                );
                                continue;
                            }
                            Err(error) => {
                                eprintln!("원래 모델 확인 실패로 이어쓰기를 보류했습니다. {error}");
                                continue;
                            }
                        }
                        eprintln!("이어쓰기 모델 · {}", pending.model);
                    }
                    let mut context = history.complete.clone();
                    context.push(json!({"role":"user","content":pending.prompt}));
                    context.push(json!({"role":"assistant","content":pending.reply}));
                    let (added, assigned, truncated) = match generate(
                        &context[context.len().saturating_sub(16)..],
                        tokens::CONTINUE,
                        &pending.model,
                    ) {
                        Ok(generated) => generated,
                        Err(error) if archive.is_none() => return Err(error),
                        Err(error) => {
                            eprintln!("이어쓰기 실패 · {}", explain(error));
                            continue;
                        }
                    };
                    println!("Vibdle · AI 생성 > {added}");
                    (
                        pending.prompt.clone(),
                        pending.reply.clone() + &added,
                        assigned,
                        truncated,
                    )
                } else {
                    let (reply, assigned, truncated) = match generate(
                        &history.complete,
                        &prompt,
                        &model,
                    ) {
                        Ok(generated) => generated,
                        // Scripts still stop with a failure exit code.
                        Err(error) if archive.is_none() => return Err(error),
                        Err(error) => {
                            eprintln!("답변 실패 · {}", explain(error));
                            eprintln!(
                                "대화는 그대로입니다. 같은 질문을 다시 보내거나 /quit로 종료하세요."
                            );
                            continue;
                        }
                    };
                    println!("Vibdle · AI 생성 > {reply}");
                    (prompt, reply, assigned, truncated)
                };
                if let Some(store) = &mut archive
                    && let Err(e) =
                        store.append(&profile, &assigned, &prompt, &reply, truncated, continuing)
                {
                    eprintln!("{e}");
                }
                history.push(prompt, reply, assigned, truncated);
            }
            Ok(())
        }
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("Vibdle · {}", explain(e));
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_question_reaches_the_model() {
        for command in [
            "/",
            "/help 저장",
            "/hepl",
            "/quit 지금",
            "/continue 계속",
            "/HELP",
            "/resume 1",
        ] {
            assert!(mistyped_command(command), "{command}");
        }
        for question in [
            "/continue",
            "/etc/hosts 설명",
            "//주석",
            "/도움",
            "안녕",
            "/helpful 뜻",
        ] {
            assert!(!mistyped_command(question), "{question}");
        }
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn an_environment_key_wins_over_the_saved_key() {
        struct Saved(std::result::Result<Option<String>, ()>);
        impl credentials::Vault for Saved {
            fn name(&self) -> &'static str {
                "Test"
            }
            fn read(&self, _: Cloud) -> std::result::Result<Option<String>, ()> {
                self.0.clone()
            }
            fn save(&self, _: Cloud, _: &str) -> std::result::Result<(), ()> {
                Err(())
            }
            fn delete(&self, _: Cloud) -> std::result::Result<(), ()> {
                Err(())
            }
        }
        let saved = Saved(Ok(Some("dummy-saved".into())));
        let find = |environment: Option<&str>, vault: &Saved| {
            known_key(environment.map(str::to_owned), Some(vault), Cloud::OpenAI)
        };
        assert_eq!(
            find(Some("dummy-env"), &saved).unwrap().unwrap(),
            "dummy-env"
        );
        assert_eq!(find(None, &saved).unwrap().unwrap(), "dummy-saved");
        assert_eq!(find(None, &Saved(Ok(None))), Ok(None));
        assert!(find(None, &Saved(Err(()))).is_err_and(|e| e.contains("읽지 못했습니다")));
        assert_eq!(known_key(None, None, Cloud::OpenAI), Ok(None));
    }
}
