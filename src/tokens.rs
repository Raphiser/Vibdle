// Token budgets are per upstream request. The serving deployment, when known,
// takes precedence over any requested preset.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const DEFAULT: u32 = 16_384;
pub const MAX_REQUEST: u32 = 1_048_576;
pub const CONTINUE: &str = "앞 답변이 출력 한도에서 끊겼습니다. 직전 글자 다음부터 원래 요청의 답변만 이어서 작성하세요. 앞부분이나 서두를 반복하지 말고 코드와 문단 형식을 유지하세요.";

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<bool>,
    pub context: Option<u32>,
    pub output: Option<u32>,
    #[serde(skip)]
    pub suggestion_effort: Option<&'static str>,
    #[serde(skip)]
    pub reasoning: bool,
    #[serde(skip)]
    pub mandatory_reasoning: bool,
    #[serde(skip)]
    pub reasoning_budget: bool,
}

pub type Catalog = BTreeMap<String, Limits>;

impl Limits {
    pub fn cap_output(self, requested: u32) -> u32 {
        requested.min(self.output.unwrap_or(MAX_REQUEST))
    }
}

fn positive(v: &Value) -> Option<u32> {
    u32::try_from(v.as_u64()?).ok().filter(|n| *n > 0)
}

pub fn catalog(data: &Value) -> Result<Catalog, String> {
    let mut result = Catalog::new();
    for item in data["data"].as_array().ok_or("잘못된 모델 목록")? {
        let Some(id) = item["id"]
            .as_str()
            .filter(|s| !s.is_empty() && !s.contains(char::is_control))
        else {
            continue;
        };
        let limits = result.entry(id.to_owned()).or_default();
        let top = &item["top_provider"];
        limits.mandatory_reasoning |= item["reasoning"]["mandatory"] == true;
        limits.reasoning_budget |= item["reasoning"]["supports_max_tokens"] == true;
        limits.reasoning |= limits.mandatory_reasoning
            || limits.reasoning_budget
            || item["reasoning"]["default_enabled"] == true
            || item["supported_parameters"]
                .as_array()
                .is_some_and(|values| {
                    values
                        .iter()
                        .any(|s| s == "reasoning" || s == "reasoning_effort")
                });
        if let Some(efforts) = item["reasoning"]["supported_efforts"].as_array() {
            limits.suggestion_effort = ["minimal", "low"]
                .into_iter()
                .find(|level| efforts.iter().any(|v| v == level));
        }
        limits.image = item["architecture"]["input_modalities"]
            .as_array()
            .or_else(|| item["input_modalities"].as_array())
            .map(|list| list.iter().any(|m| m == "image"))
            .or_else(|| item["supports_vision"].as_bool());
        limits.context = [
            limits.context,
            positive(&item["context_length"]),
            positive(&item["max_model_len"]),
            positive(&top["context_length"]),
            positive(&item["max_context_length"]),
        ]
        .into_iter()
        .flatten()
        .min();
        limits.output = [
            limits.output,
            positive(&item["max_completion_tokens"]),
            positive(&top["max_completion_tokens"]),
            positive(&item["max_output_tokens"]),
        ]
        .into_iter()
        .flatten()
        .min();
    }
    if result.is_empty() {
        return Err("사용 가능한 모델이 없습니다.".into());
    }
    Ok(result)
}

pub fn validate(n: u32) -> Result<u32, String> {
    if (1..=MAX_REQUEST).contains(&n) {
        Ok(n)
    } else {
        Err("출력 토큰 수는 1~1,048,576 사이 정수로 입력하세요.".into())
    }
}

// Templates and tokenizers differ. Reserve framing space and estimate text
// from UTF-8 size. The provider's final usage is always kept separately.
pub fn estimated_tokens(text: &str) -> usize {
    // Many tokenizers emit one token per digit, and one for a separator inside
    // a table or figure. Ordinary words stay near three characters per token.
    let bytes = text.as_bytes();
    let digit = |i: Option<usize>| i.and_then(|i| bytes.get(i)).is_some_and(u8::is_ascii_digit);
    let mut single = 0_usize;
    let mut ascii = 0_usize;
    for (i, byte) in bytes.iter().enumerate() {
        if byte.is_ascii_digit()
            || (byte.is_ascii_punctuation() && (digit(i.checked_sub(1)) || digit(Some(i + 1))))
        {
            single += 1;
        } else if byte.is_ascii() {
            ascii += 1;
        }
    }
    single + ascii.div_ceil(3) + (bytes.len() - ascii - single).div_ceil(2)
}
fn cost(m: &Value) -> usize {
    8 + estimated_tokens(m["content"].as_str().unwrap_or_default())
}

pub fn payload(
    model: &str,
    history: &[Value],
    prompt: &str,
    requested: u32,
    limits: Limits,
    stream: bool,
) -> Result<Value, String> {
    let mut max = limits.cap_output(validate(requested)?);
    let last = json!({"role":"user","content":prompt});
    let mut history = history;
    if let Some(context) = limits.context {
        let mut used = cost(&last) + 32 + history.iter().map(cost).sum::<usize>();
        // Keep the most recent exchange, especially the seam of a continuation.
        let reserve = max.min(context / 4).max(1) as usize;
        while used + reserve > context as usize && history.len() > 2 {
            used -= cost(&history[0]) + cost(&history[1]);
            history = &history[2..];
        }
        max = max.min((context as usize).saturating_sub(used) as u32);
        if max == 0 {
            return Err(crate::failure::CONTEXT.into());
        }
    }
    let mut messages = history.to_vec();
    messages.push(last);
    let mut body = json!({"model":model,"messages":messages,"max_tokens":max,"stream":stream});
    if stream {
        body["stream_options"] = json!({"include_usage":true});
    }
    Ok(body)
}

pub fn usage(data: &Value) -> Value {
    let mut usage = json!({});
    for field in ["prompt_tokens", "completion_tokens", "total_tokens"] {
        if let Some(n) = data[field].as_u64() {
            usage[field] = json!(n);
        }
    }
    if let Some(n) = data["completion_tokens_details"]["reasoning_tokens"]
        .as_u64()
        .or_else(|| data["output_tokens_details"]["reasoning_tokens"].as_u64())
        .or_else(|| data["reasoning_tokens"].as_u64())
    {
        usage["reasoning_tokens"] = json!(n);
    }
    usage
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn leave_output_space_and_keep_the_latest_turn() {
        let history = [
            json!({"role":"user","content":"old"}),
            json!({"role":"assistant","content":"x".repeat(620)}),
            json!({"role":"user","content":"new"}),
            json!({"role":"assistant","content":"부분 답변"}),
        ];
        let limits = Limits {
            context: Some(300),
            ..Default::default()
        };
        let body = payload("q", &history, "continue", DEFAULT, limits, false).unwrap();
        assert_eq!(body["messages"].as_array().unwrap().len(), 3);
        assert_eq!(body["messages"][1], history[3]);
        assert!(body["max_tokens"].as_u64().unwrap() > 200);
        assert!(payload("q", &history, &"y".repeat(900), DEFAULT, limits, false).is_err());
    }
    #[test]
    fn numeric_tables_are_not_underestimated() {
        let table = "2026-01-05,1204,98.5\n".repeat(50);
        // One token per digit and separator, as Qwen and Llama tokenize them.
        assert!(estimated_tokens(&table) >= 50 * 20);
        let prose = "the quick brown fox jumps over ".repeat(10);
        assert!(estimated_tokens(&prose) <= prose.len() / 2);
        assert_eq!(estimated_tokens("한글"), 3);
    }
    #[test]
    fn actual_deployment_caps_requested_budget() {
        let models=catalog(&json!({"data":[{"id":"q","context_length":20000,"top_provider":{"max_completion_tokens":9000}},{"id":"local","max_model_len":8192}]})).unwrap();
        assert_eq!(
            payload("q", &[], "hi", 32768, models["q"], false).unwrap()["max_tokens"],
            9000
        );
        let small = payload("local", &[], "hi", DEFAULT, models["local"], true).unwrap();
        assert!(small["max_tokens"].as_u64().unwrap() < 8192);
        assert_eq!(small["stream_options"]["include_usage"], true);
        assert_eq!(
            payload("q", &[], "hi", 42, models["q"], false).unwrap()["max_tokens"],
            42
        );
        assert!(validate(0).is_err());
        assert!(validate(MAX_REQUEST + 1).is_err());
    }
}
