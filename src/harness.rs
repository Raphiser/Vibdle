use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, String>;

fn answer(message: &Value) -> Result<String> {
    if message["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty())
    {
        return Err("예상하지 않은 도구 호출을 차단했습니다.".into());
    }
    let text = message["content"].as_str().unwrap_or_default().trim();
    if text.starts_with("<tool_call>") {
        return Err(crate::completion::TOOL_TEXT.into());
    }
    if text.is_empty() {
        return Err(crate::failure::EMPTY.into());
    }
    Ok(text.to_string())
}

// A synthetic two-turn probe. Neither the filesystem nor user history is sent.
pub fn probe(model: &str, budget: u32, mut send: impl FnMut(Value) -> Result<Value>) -> Result<()> {
    let mut payload = json!({
        "model":model, "stream":false, "max_tokens":budget,
        "messages":[{"role":"user","content":"lookup_test_code를 한 번 호출하세요. 도구가 돌려준 코드를 다른 설명 없이 그대로 답하세요."}],
        "tools":[{"type":"function","function":{
            "name":"lookup_test_code","description":"이번 진단의 테스트 코드 조회",
            "parameters":{"type":"object","properties":{},"additionalProperties":false}
        }}]
    });
    let first = send(payload.clone())?;
    let calls = first["tool_calls"]
        .as_array()
        .filter(|c| c.len() == 1)
        .ok_or("구조화된 도구 호출이 한 번 필요합니다. 모델과 서버의 도구 지원을 확인하세요.")?;
    let call = &calls[0];
    let id = call["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("도구 호출 ID가 없습니다.")?;
    let args = call["function"]["arguments"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    if first["role"] != "assistant"
        || call["type"] != "function"
        || call["function"]["name"] != "lookup_test_code"
        || args != Some(json!({}))
    {
        return Err("허용되지 않은 도구 또는 인수입니다.".into());
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        % 100_000_000;
    let code = format!("Vibdle-{nonce:08}");
    let history = payload["messages"].as_array_mut().unwrap();
    history.push(first.clone());
    history.push(json!({"role":"tool","tool_call_id":id,"content":code}));
    let last = send(payload)?;
    if answer(&last)? != code {
        return Err("도구 결과가 최종 답변과 일치하지 않습니다.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn probe_requires_real_return_value() {
        let mut count = 0;
        probe("qwen", 1024, |body| {
            count += 1;
            assert_eq!(body["model"], "qwen");
            assert_eq!(body["max_tokens"], 1024);
            if count == 1 {
                Ok(
                    json!({"role":"assistant","tool_calls":[{"id":"x","type":"function",
                    "function":{"name":"lookup_test_code","arguments":"{}"}}]}),
                )
            } else {
                let tool = &body["messages"][2];
                assert_eq!(tool["tool_call_id"], "x");
                assert_eq!(tool["role"], "tool");
                Ok(json!({"content":tool["content"]}))
            }
        })
        .unwrap();
        assert_eq!(count, 2);
    }
    #[test]
    fn reject_fake_calls() {
        assert!(probe("m", 2048, |_| Ok(json!({"content":"<tool_call>fake"}))).is_err());
        assert!(
            probe("m", 2048, |_| Ok(
                json!({"role":"assistant","tool_calls":[{"id":"x","type":"function",
            "function":{"name":"shell","arguments":"{}"}}]})
            ))
            .is_err()
        );
    }
}
