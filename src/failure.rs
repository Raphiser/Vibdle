//! Classify the app's own error messages so the browser can offer a matching
//! next step. Upstream error bodies never reach this point.

pub const CONTEXT: &str = "입력이 모델의 문맥 한도를 넘었습니다. 입력이나 이전 대화를 줄이거나 더 긴 문맥을 지원하는 모델을 선택하세요.";
pub const EMPTY: &str = "모델이 빈 답변을 보냈어요. 다른 모델을 선택하거나 다시 시도해 주세요.";
pub const CANCELLED: &str = "사용자가 요청을 중단했습니다.";

// The order matters. A tool timeout must not suggest changing the model server.
const KINDS: [(&str, &[&str]); 19] = [
    ("cancelled", &["요청을 중단했습니다", "브라우저 연결 종료"]),
    ("changed", &["서버 연결 정보가 변경"]),
    ("settings", &["저장된 서버 설정을 읽지 못"]),
    ("empty", &["빈 답변을 보냈"]),
    ("approval", &["승인"]),
    ("context", &["문맥 한도"]),
    // The advice for these codes also names tools. A tool's own HTTP failure
    // is worded differently: "HTTP 응답 오류 (404)".
    ("request", &["HTTP 400 ·", "HTTP 404 ·", "HTTP 422 ·"]),
    (
        "tool",
        &[
            "MCP",
            "도구",
            "스킬",
            "HTTP 응답 오류",
            "HTTP 연결 실패",
            "UTF-8 응답",
        ],
    ),
    ("plan", &["작업 계획"]),
    ("auth", &["HTTP 401", "HTTP 403", "API 키"]),
    ("credit", &["HTTP 402"]),
    ("rate", &["HTTP 429"]),
    ("busy", &["실행 슬롯", "요청이 많습니다"]),
    ("timeout", &["시간 초과"]),
    ("refused", &["모델 서버가 꺼져"]),
    ("dns", &["서버 이름을 찾지 못"]),
    ("tls", &["TLS 인증서를 확인하지 못"]),
    (
        "connection",
        &[
            "서버 연결 실패",
            "연결이 끊어",
            "모델 목록 연결 실패",
            "응답 수신 실패",
        ],
    ),
    ("request", &["HTTP 3"]),
];

pub fn kind(message: &str) -> &'static str {
    KINDS
        .iter()
        .find(|(_, terms)| terms.iter().any(|term| message.contains(term)))
        .map_or(
            if message.contains("HTTP 5") {
                "server"
            } else {
                "other"
            },
            |(kind, _)| kind,
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn each_cause_has_its_own_kind() {
        for (message, expected) in [
            (CANCELLED, "cancelled"),
            (CONTEXT, "context"),
            ("HTTP 401 · API 키와 접근 권한을 확인하세요.", "auth"),
            (
                "HTTP 402 · 계정 크레딧 또는 사용 한도를 확인하세요.",
                "credit",
            ),
            (
                "HTTP 429 · 요청 한도 초과. 잠시 후 다시 시도하세요.",
                "rate",
            ),
            ("HTTP 503 · 서버 요청 실패", "server"),
            ("MCP 응답 시간 초과 · 자동 재시도 안 함", "tool"),
            ("모델 서버 응답 시간 초과", "timeout"),
            (
                "승인 시간 초과 또는 중단 · 도구를 실행하지 않았습니다.",
                "approval",
            ),
            (EMPTY, "empty"),
            (
                "HTTP 400 · 모델 ID, 주소와 도구 지원 여부를 확인하세요.",
                "request",
            ),
            (
                "HTTP 404 · 모델 ID, 주소와 도구 지원 여부를 확인하세요.",
                "request",
            ),
            (
                "HTTP 422 · 모델 ID, 주소와 도구 지원 여부를 확인하세요.",
                "request",
            ),
            ("HTTP 응답 오류 (404)", "tool"),
            ("모델 응답 연결이 끊어졌습니다.", "connection"),
            ("모델이 정상적으로 응답을 마치지 못했습니다.", "other"),
        ] {
            assert_eq!(kind(message), expected, "{message}");
        }
    }
}
