//! Rank already validated proposals, without inventing actions or changing
//! button text. Answers to a question can intentionally differ by one word.
use super::key;
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Intent {
    Complete,
    Check,
    Shorten,
    Style,
    Expand,
    Compare,
    Mail,
    Report,
    List,
    Table,
    Other,
}

// Use the last requested format for transformations such as a report
// turned into a mail draft. Keep the original label when ranking choices.
fn writing_format(s: &str) -> Intent {
    let last = |words: &[&str]| words.iter().filter_map(|w| s.rfind(w)).max();
    let mail = last(&["메일", "전자우편", "편지", "서신", "회신", "답장", "mail"]);
    let report = last(&[
        "보고서",
        "보고용",
        "보고자료",
        "보고문서",
        "리포트",
        "레포트",
        "브리핑",
        "기안서",
        "품의서",
        "의사결정문서",
        "report",
        "briefing",
        "executivesummary",
    ]);
    if report > mail {
        Intent::Report
    } else if mail.is_some() {
        Intent::Mail
    } else {
        Intent::Other
    }
}

#[cfg(test)]
fn requests_report(s: &str) -> bool {
    writing_format(&key(s)) == Intent::Report
}

fn intent(s: &str) -> Intent {
    use Intent::*;
    let has = |parts: &[&str]| parts.iter().any(|part| s.contains(part));
    if has(&[
        "완성본",
        "최종본",
        "마무리",
        "통합본",
        "최종안",
        "전체에반영",
        "완성하기",
        "finalize",
        "finaldraft",
        "consolidate",
    ]) {
        Complete
    } else if has(&[
        "확인", "검토", "대조", "점검", "검증", "누락", "오류", "check", "verify", "review",
        "audit",
    ]) {
        Check
    } else if let format @ (Mail | Report) = writing_format(s) {
        format
    } else if has(&["체크리스트", "준비물목록", "할일목록", "checklist"]) {
        List
    } else if has(&["표로", "비교표", "일정표", "기록표", "표만들", "table"]) {
        Table
    } else if has(&[
        "줄이",
        "줄여",
        "짧",
        "간결",
        "압축",
        "축약",
        "간단",
        "요약",
        "한문장",
        "shorten",
        "briefer",
        "concise",
        "summari",
    ]) {
        Shorten
    } else if has(&[
        "문체",
        "어조",
        "톤으로",
        "다듬",
        "부드",
        "따뜻",
        "다정",
        "친근",
        "정중",
        "고급스럽",
        "감성",
        "포근",
        "표현바꾸",
        "어투",
        "polish",
        "tone",
        "warmer",
        "rephrase",
        "friendlier",
    ]) {
        Style
    } else if has(&[
        "늘리",
        "자세",
        "상세",
        "구체화",
        "세분화",
        "상세화",
        "살붙",
        "expand",
        "detail",
    ]) {
        Expand
    } else if has(&["비교", "차이", "대안", "compare", "contrast"]) {
        Compare
    } else {
        Other
    }
}

pub(super) fn needs_answer(reply: &str) -> bool {
    let s = reply.trim();
    if s.chars().count() > 300
        || s.contains("~~~")
        || s.contains("```")
        || s.contains("|---")
        || s.lines()
            .filter(|line| line.trim_start().starts_with(['-', '•']))
            .count()
            > 1
    {
        return false;
    }
    let last = s.lines().next_back().unwrap_or_default().trim();
    if last.starts_with(['“', '‘', '>', '"']) || last.contains(": ") {
        return false;
    }
    let compact = key(s);
    let explicit = [
        "알려주세요",
        "알려줘",
        "골라주세요",
        "선택해주세요",
        "정해주세요",
        "보내주세요",
        "입력해주세요",
        "제공해주세요",
        "첨부해주세요",
        "지정해주세요",
        "whichone",
        "pleasechoose",
        "pleasespecify",
        "pleaseprovide",
    ];
    if explicit
        .iter()
        .any(|v| compact.ends_with(v) || compact.starts_with(v))
    {
        return true;
    }
    if !s.ends_with(['?', '？']) {
        return false;
    }
    // A finished script, quotation or FAQ may also end with a question.
    let request = key(last);
    [
        "원하시",
        "할까요",
        "할까",
        "인가요",
        "좋을까요",
        "몇분",
        "어떤",
        "어떻게",
        "고르",
        "있나요",
        "주실",
        "주시겠",
        "하시겠",
        "wouldyou",
        "couldyou",
        "which",
        "what",
        "howmany",
        "doyou",
    ]
    .iter()
    .any(|w| request.contains(w))
        || (s.lines().count() == 1 && !s.contains(['“', '”', '"', ':']) && s.chars().count() < 100)
}

// Compare the requested operation, not just common nouns in a topic. Keep
// distinct numbered alternatives and let unclassified languages keep their
// own ordering unless the texts are near-identical.
fn related(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let ai = intent(a);
    let bi = intent(b);
    if ai != bi {
        return false;
    }
    if ai != Intent::Other {
        return true;
    }
    let a: Vec<_> = a.chars().collect();
    let b: Vec<_> = b.chars().collect();
    if a.len().min(b.len()) < 6
        || a.iter()
            .filter(|c| c.is_numeric())
            .ne(b.iter().filter(|c| c.is_numeric()))
    {
        return false;
    }
    let shared = a
        .windows(2)
        .filter(|part| b.windows(2).any(|x| x == *part))
        .count();
    shared * 4 >= (a.len().max(b.len()) - 1) * 3
}

// A set with only stylistic variations still needs a second attempt.
pub(super) fn useful(next: &Value) -> bool {
    next["ask"] == true
        || next["options"].as_array().is_some_and(|items| {
            items.iter().any(|v| {
                !matches!(
                    intent(&key(v.as_str().unwrap_or_default())),
                    Intent::Shorten | Intent::Style
                )
            })
        })
}

pub(super) fn curate(next: &mut Value, history: &[Value], prompt: &str, reply: &str) {
    if next["ask"] == true {
        return;
    }
    let Some(options) = next["options"].as_array_mut() else {
        return;
    };
    let original = history
        .first()
        .and_then(|m| m["content"].as_str())
        .unwrap_or(prompt);
    let goal = key(&original.chars().take(600).collect::<String>());
    let latest = key(&prompt.chars().take(600).collect::<String>());
    let content = key(&reply.chars().take(4000).collect::<String>());
    let mut recent: Vec<_> = history
        .iter()
        .skip(1)
        .filter(|t| t["role"] == "user")
        .filter_map(|t| t["content"].as_str())
        .rev()
        .take(3)
        .map(|s| intent(&key(&s.chars().take(100).collect::<String>())))
        .collect();
    if !history.is_empty() {
        recent.push(intent(&latest));
    }
    let mut kept: Vec<String> = vec![];
    options.sort_by_key(|v| {
        let label = v.as_str().unwrap_or_default();
        let kind = intent(&key(label));
        let relevant = label.split_whitespace().any(|w| {
            let stem = key(w).chars().take(2).collect::<String>();
            stem.chars().count() == 2
                && (goal.contains(&stem) || latest.contains(&stem) || content.contains(&stem))
        });
        // Preserve the model's goal-first order within the non-repetitive
        // group. Demote surface edits, especially after one was just used.
        (
            kind != Intent::Other && recent.contains(&kind),
            matches!(kind, Intent::Shorten | Intent::Style),
            !relevant,
            kind != Intent::Complete,
        )
    });
    options.retain(|v| {
        let k = key(v.as_str().unwrap_or_default());
        if kept.iter().any(|old| related(old, &k)) {
            return false;
        }
        kept.push(k);
        true
    });
    options.truncate(4);
}

pub(super) fn merge(
    best: &mut Option<Value>,
    mut next: Value,
    history: &[Value],
    prompt: &str,
    reply: &str,
) {
    if let Some(prev) = best.as_ref()
        && prev["ask"] == next["ask"]
    {
        let mut all = prev["options"].as_array().cloned().unwrap_or_default();
        for item in next["options"].as_array().into_iter().flatten() {
            if !all.iter().any(|v| {
                key(v.as_str().unwrap_or_default()) == key(item.as_str().unwrap_or_default())
            }) {
                all.push(item.clone());
            }
        }
        next["options"] = json!(all);
    }
    curate(&mut next, history, prompt, reply);
    if let Some(opts) = next["options"].as_array_mut() {
        opts.truncate(4);
    }
    *best = Some(next);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_distinct_answer_values_and_prioritizes_unfinished_work() {
        let mut n = json!({"options":["설명 한 문장으로 줄이기","설명 간결하게 바꾸기","설명 따뜻하게 바꾸기","표현을 부드럽게 다듬기","비교표 완성하기","누락 점검하기"]});
        let h = [json!({"role":"user","content":"설명 비교표"})];
        curate(&mut n, &h, "설명 더 짧게", "초안");
        assert_eq!(
            n["options"],
            json!([
                "비교표 완성하기",
                "누락 점검하기",
                "설명 따뜻하게 바꾸기",
                "설명 한 문장으로 줄이기"
            ])
        );
        let mut q = json!({"ask":true,"options":["시간 20분으로 줄이기","시간 30분으로 줄이기"]});
        curate(&mut q, &h, "시간 조절", "몇 분인가요?");
        assert_eq!(q["options"].as_array().unwrap().len(), 2);
        assert!(related("shortenthetitle", "makeitconcise"));
        assert!(!related("제2장순서바꾸기", "제3장순서바꾸기"));
    }
    #[test]
    fn writing_formats_are_distinct_from_editing() {
        for text in [
            "리포트 작성",
            "레 포 트 만들기",
            "보고서",
            "메일을 보고 자료로",
            "Prepare a report",
        ] {
            assert!(requests_report(text));
            assert_eq!(intent(&key(text)), Intent::Report);
        }
        assert_eq!(intent(&key("리포트 내용을 전자우편으로")), Intent::Mail);
        assert_eq!(intent(&key("리포트 수치 대조")), Intent::Check);
    }
    #[test]
    fn distinguishes_requests_from_finished_text() {
        for q in [
            "몇 분으로 할까요?",
            "필요한 파일을 첨부해 주세요.",
            "Which date would you prefer?",
        ] {
            assert!(needs_answer(q));
        }
        for s in [
            "준비 완료",
            "제목: 봄이 오나요?",
            "‘이야기’\n“봄이 올까?”",
            "|---|\n어떤가요?",
        ] {
            assert!(!needs_answer(s));
        }
    }
}
