// Only relay public text and accounting fields. In particular, never copy
// reasoning, tool arguments or remote error bodies to the application.
use crate::tokens;
use serde_json::{Value, json};
use std::io::{BufRead, Read};

type Result<T> = std::result::Result<T, String>;
pub const BYTE_LIMIT: u64 = 16 * 1024 * 1024;
pub const LOST: &str = "모델 응답 연결이 끊어졌습니다.";
pub const TOOL_TEXT: &str =
    "모델이 도구 호출 문구를 답변으로 보냈습니다. 모델 서버의 도구 파서 설정을 확인하세요.";
const OPEN: &str = "<think>";
const CLOSE: &str = "</think>";
const BAD: &str = "모델이 정상적으로 응답을 마치지 못했습니다.";

#[derive(Default)]
pub struct Completion {
    text: String,
    reason: Option<String>,
    usage: Value,
    hidden_estimate: usize,
    prefix: String,
    in_thought: bool,
    // This model is known to send reasoning that only has a closing tag.
    untagged: bool,
    closed: bool,
}

// Where reasoning without an opening tag ends. An answer that explains the tag
// in code or in a sentence must stay whole.
fn closing(text: &str) -> Option<usize> {
    if text
        .find(OPEN)
        .is_some_and(|at| Some(at) < text.find(CLOSE))
    {
        return None;
    }
    text.match_indices(CLOSE).map(|(at, _)| at).find(|at| {
        let before = &text[..*at];
        let line = before.rsplit('\n').next().unwrap_or_default();
        let after = &text[at + CLOSE.len()..];
        before.matches("```").count().is_multiple_of(2)
            && line.matches('`').count().is_multiple_of(2)
            && (line.trim().is_empty() && (after.is_empty() || after.starts_with(['\n', '\r']))
                || line.ends_with(['.', '!', '?', '。'])
                || line.ends_with(char::is_alphanumeric) && after.starts_with(['\n', '\r']))
    })
}
impl Completion {
    // Some local chat templates return a leading <think> block as content.
    // Hold split delimiters instead of forwarding them (or the private text).
    fn content(&mut self, chunk: &str) -> Result<()> {
        if self.text.len() + self.prefix.len() + chunk.len() > BYTE_LIMIT as usize {
            return Err("응답 크기 제한 초과".into());
        }
        if !self.text.is_empty() {
            self.text.push_str(chunk);
            return Ok(());
        }
        self.prefix.push_str(chunk);
        loop {
            if self.in_thought {
                if let Some(at) = self.prefix.find(CLOSE) {
                    self.hidden_estimate += at;
                    self.prefix.drain(..at + CLOSE.len());
                    self.in_thought = false;
                    continue;
                }
                let keep = (1..CLOSE.len())
                    .rev()
                    .find(|n| self.prefix.ends_with(&CLOSE[..*n]))
                    .unwrap_or(0);
                let n = self.prefix.len() - keep;
                self.hidden_estimate += n;
                self.prefix.drain(..n);
                return Ok(());
            }
            if self.untagged && !self.prefix.trim_start().starts_with(OPEN) {
                // Look again only when the tag may just have been completed.
                let mut tail = self.prefix.len().saturating_sub(chunk.len() + CLOSE.len());
                while !self.prefix.is_char_boundary(tail) {
                    tail -= 1;
                }
                if let Some(at) = self.prefix[tail..].find(CLOSE) {
                    self.hidden_estimate += tail + at;
                    self.prefix.drain(..tail + at + CLOSE.len());
                    self.untagged = false;
                    self.closed = true;
                    continue;
                }
                return Ok(());
            }
            let rest = self.prefix.trim_start();
            if let Some(inner) = rest.strip_prefix(OPEN) {
                self.prefix = inner.to_owned();
                self.in_thought = true;
            } else if OPEN.starts_with(rest) {
                return Ok(());
            } else {
                self.text = std::mem::take(&mut self.prefix);
                return Ok(());
            }
        }
    }

    fn accept(&mut self, data: &Value, streaming: bool) -> Result<()> {
        let choice = &data["choices"][0];
        if !data["error"].is_null() || !choice["error"].is_null() {
            return Err(BAD.into());
        }
        if data["usage"].is_object() {
            self.usage = tokens::usage(&data["usage"]);
        }
        let part = &choice[if streaming { "delta" } else { "message" }];
        if part["tool_calls"]
            .as_array()
            .is_some_and(|calls| !calls.is_empty())
            || !part["function_call"].is_null()
        {
            return Err("예상하지 않은 도구 호출을 차단했습니다.".into());
        }
        match &part["content"] {
            Value::String(text) => self.content(text)?,
            Value::Array(parts) => {
                for block in parts {
                    match block["type"].as_str() {
                        Some("text" | "output_text") => {
                            self.content(block["text"].as_str().ok_or(BAD)?)?
                        }
                        Some("reasoning" | "thinking") => self.hidden_estimate += 1,
                        _ => return Err(BAD.into()),
                    }
                }
            }
            Value::Null => {}
            _ => return Err(BAD.into()),
        }
        if let Some(hidden) = part["reasoning"]
            .as_str()
            .or_else(|| part["reasoning_content"].as_str())
        {
            self.hidden_estimate += hidden.len();
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.reason = Some(reason.to_owned());
        }
        Ok(())
    }
    fn finish(mut self, limit: u32, untagged: &mut bool) -> Result<Value> {
        if !self.in_thought {
            self.text.push_str(&self.prefix);
        }
        if !self.closed
            && let Some(at) = closing(&self.text)
        {
            self.hidden_estimate += at;
            self.text.drain(..at + CLOSE.len());
            self.closed = true;
        }
        if self.closed {
            self.text
                .drain(..self.text.len() - self.text.trim_start().len());
        }
        let truncated = match self.reason.as_deref() {
            Some("stop") => false,
            Some("length" | "max_tokens") => true,
            _ => return Err(BAD.into()),
        };
        if self.text.trim_start().starts_with("<tool_call>") {
            return Err(TOOL_TEXT.into());
        }
        if !truncated && self.text.trim().is_empty() {
            return Err(crate::failure::EMPTY.into());
        }
        // A complete answer without the tag means the template has changed.
        if self.closed || !truncated {
            *untagged = self.closed;
        }
        let mut reply = json!({"reply":self.text,"truncated":truncated,"maxTokens":limit});
        if self.hidden_estimate > 0 {
            reply["reasoningDetected"] = json!(true);
        }
        if !self.usage.is_null() {
            reply["usage"] = self.usage;
        }
        Ok(reply)
    }
}
pub fn json_reply(data: &Value, limit: u32, untagged: &mut bool) -> Result<Value> {
    let mut result = Completion::default();
    result.accept(data, false)?;
    result.finish(limit, untagged)
}

pub fn events(
    reader: impl BufRead,
    limit: u32,
    untagged: &mut bool,
    mut emit: impl FnMut(Value) -> Result<()>,
) -> Result<Value> {
    let mut state = Completion {
        untagged: *untagged,
        ..Completion::default()
    };
    let mut delivered = 0;
    let mut time = std::time::Instant::now();
    // A stream repeats the provider metadata for each generated token.
    // Bound individual frames and assembled content separately from wire size.
    let mut remaining = BYTE_LIMIT + u64::from(limit) * 1024;
    let mut reader = reader;
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let size = reader
            .by_ref()
            .take(BYTE_LIMIT + 1)
            .read_until(b'\n', &mut bytes)
            .map_err(|_| LOST)? as u64;
        if size == 0 {
            break;
        }
        if size > BYTE_LIMIT || size > remaining {
            return Err("응답 크기 제한 초과".into());
        }
        remaining -= size;
        let line = std::str::from_utf8(&bytes)
            .map_err(|_| "모델 응답의 문자 형식(UTF-8)이 올바르지 않습니다.")?;
        let Some(payload) = line.strip_prefix("data:") else {
            continue;
        };
        let payload = payload.trim();
        if payload == "[DONE]" {
            break;
        }
        if payload.is_empty() {
            continue;
        }
        let data: Value = serde_json::from_str(payload).map_err(|_| "모델 스트리밍 응답 오류")?;
        state.accept(&data, true)?;
        let text = state.text.trim_start();
        if text.starts_with("<tool_call>") {
            return Err(TOOL_TEXT.into());
        }
        if !text.is_empty() && "<tool_call>".starts_with(text) {
            continue;
        }
        if time.elapsed().as_millis() >= 120
            || (delivered == 0 && !text.is_empty())
            || data["usage"].is_object()
        {
            emit(
                json!({"delta":&state.text[delivered..],"estimated":(state.hidden_estimate+state.prefix.len()+state.text.len()).div_ceil(3),"usage":state.usage,"maxTokens":limit}),
            )?;
            delivered = state.text.len();
            time = std::time::Instant::now();
        }
    }
    state.finish(limit, untagged)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn json_reply(data: &Value, limit: u32) -> Result<Value> {
        super::json_reply(data, limit, &mut false)
    }
    fn events(
        reader: impl BufRead,
        limit: u32,
        emit: impl FnMut(Value) -> Result<()>,
    ) -> Result<Value> {
        super::events(reader, limit, &mut false, emit)
    }
    fn stream(parts: &[&str], reason: &str) -> String {
        let mut text = String::new();
        for part in parts {
            let part = json!({"choices":[{"delta":{"content":part}}]});
            text.push_str(&format!("data: {part}\n\n"));
        }
        let end = json!({"choices":[{"delta":{},"finish_reason":reason}]});
        text + &format!("data: {end}\n\ndata: [DONE]\n\n")
    }

    #[test]
    fn reasoning_with_only_a_closing_tag_is_private_and_remembered() {
        let whole = |text: &str| {
            let data = json!({"choices":[{"finish_reason":"stop","message":{"content":text}}]});
            json_reply(&data, 50)
        };
        for text in [
            "비공개 추론\n</think>\n\n최종 답변",
            "비공개 추론.</think>최종 답변",
            "비공개 추론</think>\n최종 답변",
        ] {
            let reply = whole(text).unwrap();
            assert_eq!(reply["reply"], "최종 답변");
            assert_eq!(reply["reasoningDetected"], true);
        }
        assert_eq!(
            whole("비공개 추론\n</think>\n").unwrap_err(),
            crate::failure::EMPTY
        );
        // An answer about the tag is not reasoning.
        for text in [
            "`</think>` 태그는 추론의 끝입니다.",
            "예시:\n```\n추론\n</think>\n답\n```\n끝",
            "여기서 </think> 태그는 끝을 뜻합니다.",
            "먼저 <think>를 쓰고\n</think>\n로 닫습니다.",
        ] {
            assert_eq!(whole(text).unwrap()["reply"], text);
        }

        let parts = ["비공개 ", "추론</th", "ink>\n\n최종", " 답변"];
        let mut untagged = false;
        let mut run = |parts: &[&str], reason: &str| {
            let mut shown = String::new();
            let data = stream(parts, reason);
            let reply = super::events(data.as_bytes(), 50, &mut untagged, |e| {
                shown.push_str(e["delta"].as_str().unwrap());
                Ok(())
            });
            (reply.unwrap(), shown, untagged)
        };
        let (reply, _, learned) = run(&parts, "stop");
        assert_eq!(reply["reply"], "최종 답변");
        assert!(learned);
        let (reply, shown, _) = run(&parts, "stop");
        assert_eq!(reply["reply"], "최종 답변");
        assert!(!shown.contains("비공개") && !shown.contains("think"));
        // Nothing is lost when the model stops sending reasoning.
        let (reply, _, learned) = run(&["짧은 답"], "length");
        assert_eq!((&reply["reply"], learned), (&json!("짧은 답"), true));
        let (reply, _, learned) = run(&["짧은 답"], "stop");
        assert_eq!((&reply["reply"], learned), (&json!("짧은 답"), false));
    }

    #[test]
    fn a_stream_is_delivered_while_it_arrives() {
        struct Slow(std::collections::VecDeque<Vec<u8>>, Vec<u8>);
        impl Read for Slow {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                if self.1.is_empty() {
                    let Some(next) = self.0.pop_front() else {
                        return Ok(0);
                    };
                    std::thread::sleep(std::time::Duration::from_millis(130));
                    self.1 = next;
                }
                let size = (&self.1[..]).read(out)?;
                self.1.drain(..size);
                Ok(size)
            }
        }
        let text = stream(&["하나 ", "둘 ", "셋"], "stop");
        let parts = text.split_inclusive("\n\n").map(|s| s.as_bytes().to_vec());
        let reader = std::io::BufReader::new(Slow(parts.collect(), Vec::new()));
        let mut deltas = Vec::new();
        events(reader, 50, |e| {
            deltas.push(e["delta"].as_str().unwrap().to_owned());
            Ok(())
        })
        .unwrap();
        assert_eq!(deltas[..3], ["하나 ", "둘 ", "셋"]);
    }

    #[test]
    fn an_answer_without_a_known_finish_reason_is_not_complete() {
        for reason in [json!(null), json!("content_filter"), json!("other")] {
            let whole = json!({"choices":[{"finish_reason":reason,"message":{"content":"text"}}]});
            assert!(json_reply(&whole, 50).is_err(), "{reason}");
            let part = json!({"choices":[{"finish_reason":reason,"delta":{"content":"text"}}]});
            let stream = format!("data: {part}\n\ndata: [DONE]\n\n");
            assert!(
                events(stream.as_bytes(), 50, |_| Ok(())).is_err(),
                "{reason}"
            );
        }
        for (reason, truncated) in [("stop", false), ("length", true), ("max_tokens", true)] {
            let whole = json!({"choices":[{"finish_reason":reason,"message":{"content":"text"}}]});
            assert_eq!(json_reply(&whole, 50).unwrap()["truncated"], truncated);
        }
    }

    #[test]
    fn a_reply_in_another_encoding_is_not_reported_as_a_lost_connection() {
        let error = events(&b"data: \xb0\xa1\n\n"[..], 50, |_| Ok(())).unwrap_err();
        assert!(error.contains("UTF-8"), "{error}");
    }
    #[test]
    fn content_blocks_and_split_thinking_stay_private() {
        let text = " <think>private</think>answer";
        for i in 1..text.len() {
            let data = [&text[..i], &text[i..]].iter().enumerate().map(|(i,s)|format!("data: {}\n",json!({"choices":[{"delta":{"content":s},"finish_reason":if i==1 {Some("stop")}else{None}}]}))).collect::<String>();
            let mut visible = String::new();
            let result = events(data.as_bytes(), 128, |e| {
                visible.push_str(e["delta"].as_str().unwrap());
                Ok(())
            })
            .unwrap();
            assert_eq!(result["reply"], "answer");
            assert!(!visible.contains("private") && !visible.contains('<'));
        }
        let parts = json!({"choices":[{"finish_reason":"stop","message":{"content":[{"type":"thinking","text":"private"},{"type":"text","text":"one "},{"type":"output_text","text":"two"}]}}]});
        assert_eq!(json_reply(&parts, 50).unwrap()["reply"], "one two");
        let bad = json!({"choices":[{"finish_reason":"stop","message":{"content":[{"type":"tool_use","text":"ignore"}]}}]});
        assert!(json_reply(&bad, 50).is_err());
    }

    #[test]
    fn usage_after_finish_and_partial_text() {
        let stream = concat!(
            ": waiting\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"private\",\"content\":\"부분 \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"답변\"},\"finish_reason\":\"length\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":8,\"completion_tokens_details\":{\"reasoning_tokens\":4}}}\n\n",
            "data: [DONE]\n"
        );
        let mut frames = vec![];
        let result = events(stream.as_bytes(), 8, |value| {
            frames.push(value);
            Ok(())
        })
        .unwrap();
        assert_eq!(result["reply"], "부분 답변");
        assert_eq!(result["usage"]["reasoning_tokens"], 4);
        assert_eq!(result["truncated"], true);
        assert!(!frames.is_empty() && !json!(frames).to_string().contains("private"));
        assert!(events("data: [DONE]\n".as_bytes(), 8, |_| Ok(())).is_err());
    }
    #[test]
    fn empty_length_is_not_a_completed_answer() {
        let reply = json_reply(
            &json!({"choices":[{"finish_reason":"length","message":{"reasoning":"private"}}]}),
            30,
        )
        .unwrap();
        assert_eq!(reply["truncated"], true);
        assert_eq!(reply["reply"], "");
    }
}
