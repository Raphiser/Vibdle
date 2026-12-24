//! Fixed test data only. Never dispatch a model's plan or forward a user's extensions.
use super::{
    Engine, Job, Registry, Result, Value, agents, json, parse, tokens, verify, worker_report,
};
use crate::{harness, language, provider::Provider};
use std::time::Instant;

const PLAN: &str = r#"두 업무 A와 B를 순서대로 분리하세요. JSON 객체 하나만 출력하세요.
최상위 tasks 배열에 업무별 객체를 넣고 각 task 필드에는 업무 이름 한 글자만 쓰세요. 스킬, 도구, 인수는 생략하세요."#;
const REQUEST: &str = "사과 7개와 5개를 합한 수량을 숫자와 한글로 한 문장으로 답하세요.";

#[derive(Default)]
struct Report {
    checks: Vec<Value>,
    notes: Vec<String>,
}
impl Report {
    fn add(&mut self, id: &str, title: &str, state: &str, detail: impl Into<String>) {
        self.checks
            .push(json!({"id":id,"title":title,"state":state,"detail":detail.into()}));
    }
    fn test(&mut self, id: &str, title: &str, result: Result<()>, pass: &str) -> bool {
        match result {
            Ok(()) => {
                self.add(id, title, "pass", pass);
                true
            }
            Err(e) => {
                self.add(id, title, "fail", e);
                false
            }
        }
    }
    fn environment(&mut self, profile: &str) -> bool {
        let extensions = match Registry::load(profile, None, &|| Ok(())) {
            Ok(reg) => {
                let (skills, invalid, connected, servers, tools) = reg.diagnostics();
                let missing = reg.warnings().len().saturating_sub(invalid);
                self.add(
                    "skills",
                    "스킬 로딩",
                    if invalid == 0 { "pass" } else { "warn" },
                    format!("{skills}/{}개 · 기본 스킬 포함", skills + invalid),
                );
                self.add(
                    "mcp",
                    "MCP 연결",
                    if missing == 0 { "pass" } else { "warn" },
                    format!(
                        "{connected}/{servers}개 서버 · 허용 도구 {tools}개 · 경고 {missing}건"
                    ),
                );
                self.notes.extend_from_slice(reg.warnings());
                reg.warnings().is_empty()
            }
            Err(e) => {
                self.add(
                    "skills",
                    "스킬 로딩",
                    "unknown",
                    "확장 목록을 불러오지 못했습니다.",
                );
                self.add("mcp", "MCP 연결", "fail", e);
                false
            }
        };
        let queue = match agents::check_queue() {
            Ok(peak) if peak <= 3 && agents::MAX_RUNNING == 3 => {
                self.add(
                    "queue",
                    "동시 실행 제한",
                    "pass",
                    format!("로컬 작업 6개 완료 · 최대 {peak}개 관측 / 상한 3개"),
                );
                true
            }
            Ok(_) => {
                self.add("queue", "동시 실행 제한", "fail", "3개 제한 확인 필요");
                false
            }
            Err(error) => {
                self.add("queue", "동시 실행 제한", "unknown", error);
                false
            }
        };
        extensions && queue
    }
}

fn valid_plan(output: &Value, reg: &Registry) -> Result<()> {
    if output["truncated"] == true {
        return Err("계획이 출력 한도에서 잘렸습니다.".into());
    }
    let plan =
        parse(output["reply"].as_str().unwrap_or_default())?.ok_or("JSON 계획이 없습니다.")?;
    verify(Some(&plan), reg, PLAN)?;
    if !plan
        .tasks
        .iter()
        .map(|job| job.task.as_str())
        .eq(["A", "B"])
        || plan
            .tasks
            .iter()
            .any(|job| job.tool.is_some() || job.skill.is_some())
    {
        return Err("지정한 두 업무와 일치하지 않습니다.".into());
    }
    Ok(())
}

fn korean(policy: language::Policy, text: &str) -> bool {
    text.chars().any(|c| ('가'..='힣').contains(&c)) && policy.accepts(text)
}

fn valid_sum(out: &Value) -> bool {
    let reply = out["reply"].as_str().unwrap_or_default();
    let evidence = out["evidence"]
        .as_str()
        .unwrap_or_default()
        .split_whitespace()
        .collect::<String>();
    out["status"] == "PASS"
        && reply
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .eq(["12"])
        && ["7+5", "5+7"].iter().any(|sum| evidence.contains(sum))
}

fn worker(engine: &Engine, reg: &Registry, reserved: bool) -> Result<Value> {
    let job = Job {
        task: REQUEST.into(),
        scope: "수량 계산".into(),
        criteria: "답변에는 합계 숫자 한 개만 포함하고 evidence에 덧셈식을 적으세요.".into(),
        skill: None,
        tool: None,
        arguments: Value::Null,
    };
    agents::run(&[REQUEST.into()], |_| {
        let _slot = (!reserved)
            .then(|| agents::diagnostic_permit(engine.current))
            .transpose()?;
        let mut output = engine.worker(reg, &job, &[], REQUEST)?;
        if let Some(error) = output["error"].as_str() {
            return Err(error.to_owned());
        }
        worker_report(&mut output);
        Ok(output)
    })
    .pop()
    .unwrap()
}

fn budget(limits: tokens::Limits) -> u32 {
    // Leave at least half of a known context for instructions, history and evidence.
    let cap = limits.context.map_or(8192, |ctx| (ctx / 2).max(1));
    tokens::DEFAULT
        .min(cap)
        .min(limits.output.unwrap_or(tokens::DEFAULT))
}

pub fn run(
    provider: &Provider,
    profile: &str,
    model: &str,
    current: &(dyn Fn() -> bool + Sync),
    update_catalog: impl FnOnce(tokens::Catalog),
) -> Result<Value> {
    run_tests(provider, profile, model, current, update_catalog, None)
}

pub fn background(
    provider: &Provider,
    profile: &str,
    model: &str,
    current: &(dyn Fn() -> bool + Sync),
) -> Result<Value> {
    let slot = agents::permit(|| {
        current()
            .then_some(())
            .ok_or_else(|| "자동 진단 중지".into())
    })?;
    run_tests(provider, profile, model, current, |_| {}, Some(slot))
}

fn run_tests(
    provider: &Provider,
    profile: &str,
    model: &str,
    current: &(dyn Fn() -> bool + Sync),
    update_catalog: impl FnOnce(tokens::Catalog),
    slot: Option<std::fs::File>,
) -> Result<Value> {
    let mut report = Report::default();
    let session = provider.diagnostic_session();
    let reg = Registry::builtin()?;
    let limits = match session.catalog() {
        Ok(catalog) => {
            let found = catalog.get(model).copied();
            update_catalog(catalog);
            if found.is_none() {
                report
                    .notes
                    .push("모델 목록에 선택한 ID가 없어 한도를 확인하지 못했습니다.".into());
            }
            found.unwrap_or_default()
        }
        Err(e) => {
            report.notes.push(format!("모델 한도 조회 실패 · {e}"));
            tokens::Limits::default()
        }
    };
    let limit = budget(limits);
    let engine = Engine {
        guidance: false,
        criteria: Vec::new(),
        task: Default::default(),
        guided: false,
        image: None,
        instruction: None,
        assignment: None,
        model,
        profile,
        provider: &session,
        current: &|| {
            current()
                .then_some(())
                .ok_or_else(|| "연결 정보가 변경되어 진단을 중단했습니다.".into())
        },
        limits,
        budget: limit.min(2048),
        language: language::Options::default().resolve(REQUEST, &[]),
    };
    engine.check()?;
    let start = Instant::now();
    let plan = engine
        .payload(
            "Vibdle 메인 에이전트. 요청된 구조로 작업 계획을 작성하세요.",
            &[],
            PLAN,
            false,
        )
        .and_then(|body| engine.generate(body, |_| Ok(())));
    let elapsed = start.elapsed();
    let connected = report.test(
        "connection",
        "모델 연결",
        plan.as_ref().map(|_| ()).map_err(Clone::clone),
        "선택한 모델에서 응답 수신",
    );
    let mut planned = false;
    let mut worker_ok = false;
    let mut lang_ok = false;
    let mut repair = false;
    let mut native = false;
    let mut rate = None;
    if let Ok(output) = plan {
        let ms = elapsed.as_millis().max(1);
        rate = output["usage"]["completion_tokens"]
            .as_u64()
            .filter(|n| *n > 0)
            .map(|n| n as f64 / elapsed.as_secs_f64().max(0.001));
        let speed = rate.map_or_else(
            || "토큰 사용량 미제공".into(),
            |r| format!("{r:.1} 토큰/초"),
        );
        report.add(
            "speed",
            "응답 속도",
            "info",
            format!("{ms} ms · {speed} · 계획 1회, 대기 포함"),
        );
        planned = report.test(
            "plan",
            "구조화 출력",
            valid_plan(&output, &reg),
            "두 업무의 JSON 계획 검증",
        );
        engine.check()?;
        let job = worker(&engine, &reg, slot.is_some());
        match job {
            Ok(out) => {
                let reply = out["reply"].as_str().unwrap_or_default();
                worker_ok = valid_sum(&out);
                report.add(
                    "worker",
                    "서브 에이전트",
                    if worker_ok { "pass" } else { "warn" },
                    if worker_ok {
                        "합계 12와 근거를 포함한 보고서 수신"
                    } else if out["truncated"] == true {
                        "출력 한도에서 보고서가 잘렸습니다."
                    } else {
                        "합계, 근거 또는 보고서 형식 확인 필요"
                    },
                );
                if out["truncated"] == true || reply.is_empty() {
                    report.add("korean", "한국어 답변", "unknown", "완성된 답변 없음");
                } else {
                    lang_ok = korean(engine.language, reply)
                        && engine
                            .language
                            .accepts(out["evidence"].as_str().unwrap_or_default());
                    report.add(
                        "korean",
                        "한국어 답변",
                        if lang_ok { "pass" } else { "warn" },
                        if lang_ok {
                            "한글 포함 · 허용 외 문자 미검출"
                        } else {
                            "한글 누락 또는 다른 언어 혼입"
                        },
                    );
                }
            }
            Err(e) => {
                report.add("worker", "서브 에이전트", "fail", e);
                report.add(
                    "korean",
                    "한국어 답변",
                    "unknown",
                    "서브 에이전트 응답 없음",
                );
            }
        }
        engine.check()?;
        let mut fixture = json!({"reply":"합계는 42個입니다."});
        engine.normalize(&mut fixture, &mut vec![])?;
        repair = fixture["languageAction"] == "corrected"
            && korean(
                engine.language,
                fixture["reply"].as_str().unwrap_or_default(),
            );
        report.add(
            "repair",
            "자동 교정",
            if repair { "pass" } else { "warn" },
            if repair {
                "혼입 문자 교정 · 수량 42 유지"
            } else {
                "교정본 검증 실패 · 가리기 권장"
            },
        );
        let result = harness::probe(model, engine.budget, |body| {
            engine.check()?;
            session.checked_probe(body, engine.current)
        });
        native = report.test(
            "tool",
            "도구 호출",
            result,
            "테스트 도구 호출과 반환 코드 일치",
        );
    } else {
        for (id, title) in [
            ("speed", "응답 속도"),
            ("plan", "구조화 출력"),
            ("worker", "서브 에이전트"),
            ("korean", "한국어 답변"),
            ("repair", "자동 교정"),
            ("tool", "도구 호출"),
        ] {
            report.add(id, title, "unknown", "첫 요청 실패로 생략");
        }
    }
    engine.check()?;
    drop(slot);
    let local_ok = report.environment(profile);
    engine.check()?;
    let label = |v: Option<u32>| v.map_or_else(|| "미제공".into(), |n| n.to_string());
    report.add(
        "limits",
        "모델 한도",
        if limits.context.is_some() {
            "info"
        } else {
            "unknown"
        },
        format!(
            "문맥 {} · 출력 {} · 서버 목록 기준",
            label(limits.context),
            label(limits.output)
        ),
    );
    let auto = planned && worker_ok && local_ok && limit >= 1024;
    let mut reasons = vec![if auto {
        "계획과 작업 보고서 검증을 통과해 자동 분할을 권장합니다."
    } else if !planned || !worker_ok {
        "계획 또는 보고서 검증이 끝날 때까지 기본 모드를 권장합니다."
    } else if limit < 1024 {
        "출력 여유가 작아 짧은 기본 대화를 권장합니다."
    } else {
        "확장 또는 실행 슬롯을 확인한 뒤 자동 모드로 전환하세요."
    }];
    reasons.push(if limits.context.is_some() {
        "문맥의 절반을 입력과 근거에 남기고 서버 출력 한도를 반영했습니다."
    } else {
        "문맥 한도를 알 수 없어 출력은 최대 8,192개로 제안합니다."
    });
    if !native {
        reasons.push(
            "서버의 도구 호출 파서를 확인하세요. Vibdle의 JSON 작업 분할은 별도로 검사합니다.",
        );
    }
    if !lang_ok {
        reasons.push("한국어 응답을 확인하고 외국어 자료가 많다면 한국어와 영어로 고정하세요.");
    }
    if !repair {
        reasons.push("검증되지 않은 자동 교정 대신 허용 외 문자를 가립니다.");
    }
    let recommendation = connected.then(|| {
        json!({
            "mode":if auto {"work"} else {"chat"},
            "maxTokens":limit,
            "skipRepair":!repair,
            "reasons":reasons
        })
    });
    let verdict = if !connected {
        "연결 확인 필요"
    } else if !auto {
        "기본 대화 권장"
    } else if !lang_ok || !repair || !native {
        "자동 사용 가능 · 주의"
    } else {
        "자동 사용 가능"
    };
    Ok(
        json!({"model":model,"profile":profile,"checks":report.checks,"notes":report.notes,"verdict":verdict,
        "recommendation":recommendation,"limits":limits,"calls":session.attempts(),"tokensPerSecond":rate}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_foreign_actions_and_misleading_evidence() {
        let reg = Registry::builtin().unwrap();
        for plan in [
            json!({"tasks":[{"task":"A","skill":"brief"},{"task":"B"}]}),
            json!({"tasks":[{"task":"A"},{"task":"B","tool":"stats.summary","arguments":{}}]}),
            json!({"tasks":[{"task":"A"},{"task":"A"}]}),
        ] {
            assert!(valid_plan(&json!({"reply":plan.to_string()}), &reg).is_err());
        }
        assert!(valid_sum(
            &json!({"status":"PASS","reply":"합계 12개","evidence":"5 + 7 = 12"})
        ));
        assert!(!valid_sum(
            &json!({"status":"PASS","reply":"12가 아니라 11","evidence":"7+5"})
        ));
        assert!(!valid_sum(
            &json!({"status":"PASS","reply":"합계 12개","evidence":"근거 없음"})
        ));
    }
}
