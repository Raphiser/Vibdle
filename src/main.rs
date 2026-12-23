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

fn input(label: &str) -> Result<String> {
    eprint!("{label}");
    io::stderr().flush().map_err(|_| "출력 실패")?;
    let mut line = String::new();
    io::stdin().read_line(&mut line).map_err(|_| "입력 실패")?;
    Ok(line.trim().to_owned())
}

fn usage() {
    eprintln!("Vibdle by Raphiser · v{}", env!("CARGO_PKG_VERSION"));
    eprintln!(
        "Vibdle Local  |  vibdle [local] ui [--open] | models | chat MODEL | extensions | work MODEL 업무 | deep MODEL 업무 | ask MODEL 질문 | probe MODEL | diagnose MODEL | agents MODEL 작업1 작업2 ..."
    );
    #[cfg(feature = "cloud")]
    eprintln!(
        "Vibdle API  |  vibdle api [openrouter (첫 실행) | openai | anthropic] [ui [--open] | models | chat MODEL | extensions | work MODEL 업무 | deep MODEL 업무 | ask MODEL 질문 | probe MODEL | diagnose MODEL | agents MODEL 작업1 작업2 ...]"
    );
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
    // An explicit CLI environment overrides the saved account for this run.
    if let Some(key) = service.environment_key() {
        return service.connect(Some(key));
    }
    let vault = credentials::open();
    if let Some(store) = vault.as_deref() {
        match credentials::read(store, service) {
            Ok(Some(key)) => return service.connect(Some(key)),
            Ok(None) => {}
            Err(()) => {
                return Err(format!(
                    "{}에서 API 키를 읽지 못했습니다. 접근 권한을 확인하세요.",
                    store.name()
                ));
            }
        }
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
    let mut args = env::args().skip(1).peekable();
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
        usage();
        return Ok(());
    }
    if command == "mcp-stats" {
        return mcp::serve();
    }
    if command == "extensions" {
        println!(
            "{}",
            extensions::Registry::load(&profile, &|| Ok(()))?.info()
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
        usage();
        return Err("알 수 없는 명령입니다.".into());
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
        "local" => Router::local()?,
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
        Some(id) => id,
        #[cfg(feature = "cloud")]
        None if let Some(choice) = saved_model => {
            eprintln!("이전 모델 · {}", choice.id);
            choice.id.clone()
        }
        None if command == "chat" && io::stdin().is_terminal() => {
            let models = provider.models()?;
            #[cfg(feature = "cloud")]
            let prefer_qwen = matches!(service, None | Some(Cloud::OpenRouter));
            #[cfg(not(feature = "cloud"))]
            let prefer_qwen = true;
            if prefer_qwen {
                eprintln!("Qwen 모델 후보 · 전체 목록은 /models");
                for id in models
                    .iter()
                    .filter(|id| id.to_lowercase().contains("qwen"))
                {
                    eprintln!("  {id}");
                }
            } else {
                eprintln!("모델 후보 · 전체 목록은 /models");
                for id in models.iter().take(12) {
                    eprintln!("  {id}");
                }
            }
            let mut id = input("모델 ID > ")?;
            if id == "/models" {
                for name in models {
                    eprintln!("  {name}");
                }
                id = input("모델 ID > ")?;
            }
            id
        }
        _ => return Err("모델 ID가 필요합니다.".into()),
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
                if let Some(review) = event.get("review") {
                    eprintln!("{} · {}", review["status"], review["finding"]);
                }
                if let Some(stage) = event["stage"].as_str() {
                    eprintln!("{stage}");
                }
                if let Some(index) = event["index"].as_u64() {
                    eprintln!("[{}] {}", index + 1, event["state"]);
                }
                Ok(())
            })?
        };
        let text = result["reply"].as_str().unwrap_or_default();
        if result["truncated"] == true {
            eprintln!(
                "출력 토큰 한도에 도달했습니다. 대화 중에는 /continue 로 이어갈 수 있습니다."
            );
        }
        if text.trim().is_empty() {
            return Err("출력 토큰 한도를 높여 다시 요청하세요.".into());
        }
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
                        eprintln!("[{}] {error}", index + 1);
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
            eprintln!(
                "대화 시작 · /diagnose 종합 진단 · /probe 도구 진단 · /clear 새 대화 · /quit 종료"
            );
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
                let prompt = input("나 > ")?;
                match prompt.as_str() {
                    "" | "/quit" => break,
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
                            eprintln!("이어쓰기 실패 · {error}");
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
                    let (reply, assigned, truncated) =
                        generate(&history.complete, &prompt, &model)?;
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
            eprintln!("Vibdle · {e}");
            ExitCode::FAILURE
        }
    }
}
