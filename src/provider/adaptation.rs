// Each provider belongs to one server and one set of credentials. Learn only
// wire-format flags and numeric budgets, never prompts, replies or error text.
use super::Provider;
use crate::tokens::Limits;
use serde_json::Value;
use serde_json::json;
use std::{io::Read, time::Duration};

#[derive(Clone, Copy)]
pub(crate) enum Auxiliary {
    Screen,
    Criteria,
    Options,
    Meaning,
    Review,
    Recheck,
    // A quick look at a new answer. It must not shorten the first real review.
    Plan,
}

// Per kind, because a two-word classification, a set of buttons and a
// rewritten document have very different output lengths and latencies.
#[derive(Clone, Copy, Default)]
struct Observed {
    elapsed_ms: u64,
    reasoning: u64,
    retry_budget: u64,
}

impl Observed {
    fn record(&mut self, elapsed: Duration, result: Option<&Value>) {
        let ms = elapsed.as_millis().clamp(1, 300_000) as u64;
        self.elapsed_ms = if self.elapsed_ms == 0 || result.is_none() {
            ms
        } else {
            (self.elapsed_ms * 2 + ms) / 3
        };
        let Some(reply) = result else { return };
        let usage = &reply["usage"];
        let limit = reply["maxTokens"].as_u64().unwrap_or(0);
        let thinking = usage["reasoning_tokens"].as_u64().unwrap_or_else(|| {
            if reply["reasoningDetected"] == true
                || (reply["truncated"] == true
                    && reply["reply"]
                        .as_str()
                        .unwrap_or_default()
                        .trim()
                        .is_empty())
            {
                usage["completion_tokens"].as_u64().unwrap_or(limit)
            } else {
                0
            }
        });
        self.reasoning = thinking.max(self.reasoning / 2).min(65_536);
        self.retry_budget = if reply["truncated"] == true {
            limit.saturating_mul(2).max(4096)
        } else {
            0
        };
    }

    fn window(self, kind: Auxiliary, reasoning: bool, requested: u64) -> Duration {
        let (minimum, initial, maximum) = match kind {
            Auxiliary::Criteria | Auxiliary::Options => (15, if reasoning { 55 } else { 28 }, 105),
            Auxiliary::Screen | Auxiliary::Meaning => (12, if reasoning { 40 } else { 20 }, 75),
            Auxiliary::Review | Auxiliary::Recheck | Auxiliary::Plan => {
                (25, if reasoning { 90 } else { 55 }, 150)
            }
        };
        let clock = if self.elapsed_ms > 0 {
            self.elapsed_ms.div_ceil(1000) * 2 + 6
        } else {
            initial
        };
        let reserve = if self.retry_budget > 0 { 20 } else { 0 };
        let size = if matches!(
            kind,
            Auxiliary::Review | Auxiliary::Recheck | Auxiliary::Plan
        ) {
            (requested / 1024).min(12) * 3
        } else {
            0
        };
        Duration::from_secs((clock + reserve + size).clamp(minimum, maximum))
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ProposalSettings {
    pub budget: u64,
    pub lines: bool,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Model {
    proposals: ProposalSettings,
    observations: [Observed; 7],
    completion_limit: bool,
    output_cap: Option<u64>,
    omit_stream_options: bool,
    no_stream: bool,
    no_effort: bool,
    no_template_options: bool,
    simplify_planning: bool,
    // The chat template opens the reasoning itself, so only </think> arrives.
    untagged_reasoning: bool,
}

// Read a bounded error body only to classify it. It is never shown or stored.
pub(super) fn rejection(response: impl Read) -> String {
    let mut bytes = Vec::new();
    if response.take(8192).read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&bytes).to_ascii_lowercase()
}

pub(super) fn exceeds_context(text: &str) -> bool {
    [
        "maximum context length",
        "context_length_exceeded",
        "context length exceeded",
        "context window",
        "prompt is too long",
        "input is too long",
        "longer than the model's context",
        "exceeds the available context",
        "maximum input length",
        "exceed context limit",
    ]
    .iter()
    .any(|term| text.contains(term))
}

// Only an explicit output ceiling. A context-window error depends on this
// specific prompt and is not a per-model cap.
fn output_cap(text: &str) -> Option<u64> {
    static CAP: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"\bmax(?:_completion)?_tokens[`'"]?(?: must be at most | must be less than or equal to `?| must be <= | cannot exceed |: \d+ > | is too large: \d+\. this model supports at most )(\d+)"#,
        )
        .unwrap()
    });
    if exceeds_context(text) {
        return None;
    }
    let digits = CAP.captures(text)?.get(1)?;
    // "4,096" must not be read as 4.
    let grouped = text[digits.end()..]
        .strip_prefix([',', '.'])
        .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
    digits.as_str().parse().ok().filter(|n| *n > 0 && !grouped)
}

pub(super) fn exceeds_output(text: &str) -> bool {
    !exceeds_context(text)
        && ["max_tokens", "max_completion_tokens"]
            .iter()
            .any(|name| text.contains(name))
        && [
            "too large",
            "must be at most",
            "less than or equal to",
            "must be <=",
            "cannot exceed",
            "maximum allowed",
        ]
        .iter()
        .any(|term| text.contains(term))
}

// The server counted this exact prompt. When only the answer allowance is too
// large, shrink it for this request instead of rejecting a prompt that fits.
pub(super) fn fit_context(body: &mut Value, text: &str) -> bool {
    static CONTEXT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"maximum context length (?:is|of) (\d+)").unwrap()
    });
    static INPUT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(\d+) (?:input tokens|(?:tokens )?in the (?:messages|prompt)|(?:tokens )?from the input messages|(?:tokens )?of text input)",
        )
        .unwrap()
    });
    let number = |pattern: &regex::Regex| pattern.captures(text)?[1].parse::<u64>().ok();
    let (Some(context), Some(input)) = (number(&CONTEXT), number(&INPUT)) else {
        return false;
    };
    let room = context.saturating_sub(input);
    for name in ["max_tokens", "max_completion_tokens"] {
        if room >= 256 && body[name].as_u64().is_some_and(|sent| sent > room) {
            body[name] = json!(room);
            return true;
        }
    }
    false
}

impl Provider {
    fn preferences(&self, id: &str) -> Model {
        self.models
            .lock()
            .unwrap()
            .get(id)
            .copied()
            .unwrap_or_default()
    }
    fn update_preferences(&self, id: &str, apply: impl FnOnce(&mut Model)) {
        let mut models = self.models.lock().unwrap();
        if models.len() >= 256 && !models.contains_key(id) {
            models.clear();
        }
        apply(models.entry(id.to_owned()).or_default());
    }
    pub(crate) fn observe(
        &self,
        id: &str,
        kind: Auxiliary,
        elapsed: Duration,
        result: Option<&Value>,
    ) {
        self.update_preferences(id, |m| {
            m.observations[kind as usize].record(elapsed, result)
        });
    }

    pub(crate) fn auxiliary_limits(
        &self,
        id: &str,
        kind: Auxiliary,
        limits: Limits,
        requested: u64,
    ) -> (u64, Duration) {
        let seen = self.preferences(id).observations;
        let observed = match kind {
            // The same work on the same document. A first recheck without a
            // measurement of its own may expect to take as long.
            Auxiliary::Recheck if seen[kind as usize].elapsed_ms == 0 => {
                seen[Auxiliary::Review as usize]
            }
            _ => seen[kind as usize],
        };
        let reserve = observed.reasoning + observed.reasoning / 2;
        let budget = requested.max(observed.retry_budget).max(match kind {
            Auxiliary::Options => reserve + 512,
            Auxiliary::Screen | Auxiliary::Meaning => reserve + 128,
            _ => reserve + requested,
        });
        let thinking = limits.reasoning || observed.reasoning > 0 || budget >= 3072;
        (budget, observed.window(kind, thinking, requested))
    }

    // Only change the optional text-only calls. Never change the user's main
    // generation, planner, tool arguments, or explicit output ceiling.
    pub(crate) fn tune_auxiliary(
        &self,
        body: &mut Value,
        profile: &str,
        limits: Limits,
        kind: Auxiliary,
    ) {
        let cap = body["max_tokens"].as_u64().unwrap_or(0);
        if profile == "openrouter" {
            if limits.reasoning && !limits.mandatory_reasoning {
                body["reasoning"] = json!({"effort":"none"});
            } else if let Some(effort) = limits.suggestion_effort {
                body["reasoning"] = json!({"effort":effort});
            } else if limits.reasoning_budget && cap >= 2048 {
                let target = match kind {
                    Auxiliary::Screen
                    | Auxiliary::Options
                    | Auxiliary::Meaning
                    | Auxiliary::Criteria => 512,
                    Auxiliary::Review | Auxiliary::Recheck | Auxiliary::Plan => 1024,
                };
                body["reasoning"] = json!({"max_tokens":target});
            }
        } else if profile == "local" && (limits.reasoning || cap >= 3072) {
            body["chat_template_kwargs"] = json!({"enable_thinking":false});
        }
    }

    pub(crate) fn proposal_settings(&self, id: &str) -> ProposalSettings {
        self.preferences(id).proposals
    }
    pub(crate) fn remember_proposals(&self, id: &str, settings: ProposalSettings) {
        self.update_preferences(id, |m| m.proposals = settings);
    }
    pub(crate) fn simplify_planning(&self, id: &str) {
        self.update_preferences(id, |m| m.simplify_planning = true);
    }
    pub(crate) fn simple_planning(&self, id: &str) -> bool {
        self.preferences(id).simplify_planning
    }
    pub(super) fn untagged_reasoning(&self, id: &str) -> bool {
        self.preferences(id).untagged_reasoning
    }
    pub(super) fn remember_untagged_reasoning(&self, id: &str, value: bool) {
        self.update_preferences(id, |m| m.untagged_reasoning = value);
    }
    pub(crate) fn cap_output(&self, id: &str, requested: u64) -> u64 {
        self.preferences(id)
            .output_cap
            .unwrap_or(requested)
            .min(requested)
    }
    pub(super) fn adapt(&self, body: &mut Value) {
        let options = self.preferences(body["model"].as_str().unwrap_or_default());
        let Some(payload) = body.as_object_mut() else {
            return;
        };
        if options.completion_limit
            && let Some(limit) = payload.remove("max_tokens")
        {
            payload.insert("max_completion_tokens".into(), limit);
        }
        if let Some(cap) = options.output_cap {
            for name in ["max_tokens", "max_completion_tokens"] {
                if payload
                    .get(name)
                    .and_then(Value::as_u64)
                    .is_some_and(|n| n > cap)
                {
                    payload.insert(name.into(), cap.into());
                }
            }
        }
        if options.no_stream {
            payload.insert("stream".into(), Value::Bool(false));
        }
        if options.omit_stream_options || options.no_stream {
            payload.remove("stream_options");
        }
        if options.no_template_options {
            payload.remove("chat_template_kwargs");
        }
        if options.no_effort {
            payload.remove("reasoning");
        }
    }
    // A pre-generation 400/422 can name an incompatible parameter. Never
    // retry transport failures, authentication failures, 429s or server errors.
    pub(super) fn rejected_parameter(&self, body: &Value, text: &str) -> bool {
        let sent = ["max_tokens", "max_completion_tokens"]
            .iter()
            .find_map(|name| body[*name].as_u64());
        if let Some(cap) = output_cap(text)
            && sent.is_some_and(|sent| cap < sent)
        {
            self.update_preferences(body["model"].as_str().unwrap_or_default(), |m| {
                m.output_cap = Some(cap)
            });
            return true;
        }
        if ![
            "unsupported",
            "not supported",
            "does not support",
            "not allowed",
            "unrecognized",
            "unknown",
            "not permitted",
            "extra_forbidden",
            "unexpected",
            "use instead",
            "deprecated",
            "must be one of",
            "cannot be disabled",
            "mandatory",
            "invalid reasoning",
            "invalid value",
        ]
        .iter()
        .any(|s| text.contains(s))
        {
            return false;
        }
        let fix: fn(&mut Model) = if body.get("max_tokens").is_some()
            && text.contains("max_tokens")
            && text.contains("max_completion_tokens")
        {
            |m| m.completion_limit = true
        } else if body.get("stream_options").is_some() && text.contains("stream_options") {
            |m| m.omit_stream_options = true
        } else if body["stream"] == true
            && (text.contains("streaming")
                || text.contains("\"stream\"")
                || text.contains("'stream'"))
        {
            |m| m.no_stream = true
        } else if body.get("chat_template_kwargs").is_some()
            && (text.contains("chat_template_kwargs") || text.contains("enable_thinking"))
        {
            |m| m.no_template_options = true
        } else if body.get("reasoning").is_some()
            && (text.contains("reasoning") || text.contains("effort"))
        {
            |m| m.no_effort = true
        } else {
            return false;
        };
        self.update_preferences(body["model"].as_str().unwrap_or_default(), fix);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn adaptive_windows_and_reasoning_are_scoped_and_bounded() {
        use Auxiliary::*;
        let server = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let limits = Limits {
            reasoning: true,
            ..Limits::default()
        };
        let measure = |id, kind| server.auxiliary_limits(id, kind, limits, 512);
        let cold = measure("a", Options);
        let review = measure("a", Review);
        server.observe(
            "a",
            Options,
            Duration::from_secs(2),
            Some(&json!({"usage":{"reasoning_tokens":0}})),
        );
        assert!(measure("a", Options).1 < cold.1);
        server.observe(
            "a",
            Options,
            Duration::from_secs(52),
            Some(&json!({"maxTokens":4206,"truncated":true,"usage":{"reasoning_tokens":4206}})),
        );
        let (budget, time) = measure("a", Options);
        assert!(budget >= 8412 && time > Duration::from_secs(40));
        server.observe("a", Options, time, None);
        assert!(
            measure("a", Options).1 > time && measure("a", Options).1 <= Duration::from_secs(105)
        );
        assert_eq!(measure("b", Options), cold);
        assert_eq!(measure("a", Review), review);
        server.observe(
            "a",
            Review,
            Duration::from_secs(150),
            Some(&json!({"maxTokens":4096,"truncated":true,"reply":""})),
        );
        assert!(measure("a", Review).0 >= 8192);
        assert!(measure("a", Review).1 <= Duration::from_secs(150));
        assert_eq!(measure("a", Recheck), measure("a", Review));
        server.observe("a", Recheck, Duration::from_secs(2), Some(&json!({})));
        assert!(measure("a", Recheck).1 < measure("a", Review).1);
        // A quick plan leaves the time allowed for a review alone.
        let review = measure("c", Review);
        server.observe("c", Plan, Duration::from_secs(2), Some(&json!({})));
        assert!(measure("c", Plan).1 < review.1);
        assert_eq!(measure("c", Review), review);
        assert_eq!(measure("c", Recheck), review);
    }

    #[test]
    fn honor_reasoning_requirements_and_recover_from_rejected_options() {
        let server = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let catalog=crate::tokens::catalog(&json!({"data":[
            {"id":"optional","reasoning":{"mandatory":false,"default_enabled":true,"supports_max_tokens":true}},
            {"id":"locked","reasoning":{"mandatory":true,"supported_efforts":["high","low"]}},
            {"id":"budget","reasoning":{"mandatory":true,"supports_max_tokens":true}},
            {"id":"silent","reasoning":{"mandatory":true}},
            {"id":"plain"}
        ]})).unwrap();
        let make = |model: &str, cap: u64| {
            let mut body = json!({"model":model,"max_tokens":cap});
            server.tune_auxiliary(&mut body, "openrouter", catalog[model], Auxiliary::Review);
            body
        };
        assert_eq!(make("locked", 4096)["reasoning"]["effort"], "low");
        assert_eq!(make("budget", 4096)["reasoning"]["max_tokens"], 1024);
        for id in ["plain", "silent", "budget"] {
            assert!(make(id, 500).get("reasoning").is_none());
        }
        let mut body = make("optional", 3072);
        assert_eq!(body["reasoning"]["effort"], "none");
        assert!(server.rejected_parameter(&body, "reasoning cannot be disabled"));
        server.adapt(&mut body);
        assert_eq!(body, json!({"model":"optional","max_tokens":3072}));
    }

    #[test]
    fn only_explicit_output_caps_can_reduce_future_requests() {
        let server = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let mut body = json!({"model":"x","max_tokens":16384,"chat_template_kwargs":{"enable_thinking":false}});
        for other in [
            "max_tokens must be at most 4,096",
            "maximum context length is 4096",
            "max_tokens must be <= 20000",
        ] {
            assert!(!server.rejected_parameter(&body, other));
        }
        for error in [
            "max_tokens must be less than or equal to 4096.",
            "unknown field chat_template_kwargs",
        ] {
            assert!(server.rejected_parameter(&body, error));
        }
        server.adapt(&mut body);
        assert_eq!(body, json!({"model":"x","max_tokens":4096}));
        assert_eq!(server.cap_output("x", 128), 128);
        assert_eq!(server.cap_output("y", 8192), 8192);
    }

    #[test]
    fn output_caps_are_read_from_each_known_wording() {
        for error in [
            "max_tokens is too large: 16384. this model supports at most 4096 completion tokens, whereas you provided 16384.",
            "max_tokens: 16384 > 4096, which is the maximum allowed number of output tokens for this model",
            "`max_tokens` must be less than or equal to `4096`, the maximum value for `max_tokens`",
            "`max_tokens` must be less than or equal to 4096",
            "'max_completion_tokens' cannot exceed 4096",
        ] {
            let server = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
            let mut body = json!({"model":"x","max_tokens":16384});
            assert!(server.rejected_parameter(&body, error), "{error}");
            server.adapt(&mut body);
            assert_eq!(body["max_tokens"], 4096, "{error}");
            assert!(!server.rejected_parameter(&body, error), "{error}");
            assert!(exceeds_output(error));
        }
        let server = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let body = json!({"model":"x","max_tokens":16384});
        for context in [
            "max_tokens is too large: 16384. this model supports at most 4096 completion tokens; maximum context length is 8192",
            "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000",
        ] {
            assert!(!server.rejected_parameter(&body, context));
            assert!(exceeds_context(context) && !exceeds_output(context));
        }
    }

    #[test]
    fn preferences_are_scoped_to_server_and_model() {
        let a = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let b = Provider::intranet("http://127.0.0.1:8000/v1", None).unwrap();
        let payload = json!({"model":"new","stream":true,"max_tokens":1024,"stream_options":{"include_usage":true},"reasoning":{"effort":"low"}});
        for text in [
            "unsupported parameter max_tokens, use max_completion_tokens",
            "stream_options not supported",
            "unsupported reasoning effort",
        ] {
            assert!(a.rejected_parameter(&payload, text));
        }
        let mut body = payload.clone();
        a.adapt(&mut body);
        assert_eq!(
            body,
            json!({"model":"new","stream":true,"max_completion_tokens":1024})
        );
        let mut other = payload.clone();
        b.adapt(&mut other);
        assert_eq!(other, payload);
        other["model"] = json!("other");
        a.adapt(&mut other);
        assert_eq!(other["max_tokens"], 1024);
        assert!(!a.rejected_parameter(&payload, "unknown failure"));
        a.remember_proposals(
            "new",
            ProposalSettings {
                budget: 4096,
                lines: true,
            },
        );
        assert!(!a.proposal_settings("other").lines);
        assert_eq!(b.proposal_settings("new").budget, 0);
    }

    #[test]
    fn a_context_error_is_recognized_and_only_the_answer_allowance_shrinks() {
        for text in [
            "this model's maximum context length is 8192 tokens. however, you requested 9000 tokens (5000 in the messages, 4000 in the completion).",
            "'max_tokens' or 'max_completion_tokens' is too large: 4000. this model's maximum context length is 8192 tokens and your request has 5000 input tokens (4000 > 8192 - 5000).",
            "requested token count exceeds the model's maximum context length of 8192 tokens. you requested a total of 9000 tokens: 5000 tokens from the input messages and 4000 tokens for the completion.",
        ] {
            assert!(exceeds_context(text));
            let mut body = json!({"max_tokens":4000});
            assert!(fit_context(&mut body, text));
            assert_eq!(body["max_tokens"], 3192);
            assert!(!fit_context(&mut body, text));
        }
        // A prompt that fills the context by itself is never retried.
        let full =
            "maximum context length is 8192 tokens (9000 in the messages, 10 in the completion)";
        assert!(!fit_context(&mut json!({"max_tokens":4000}), full));
        assert!(!exceeds_context("unsupported parameter stream_options"));
    }
}
