use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The deployment the app talks to, fixed at build time by `build.rs`.
const CONVEX_URL: &str = env!("LIFEOS_CONVEX_URL");
const MESSAGE_CHARS: usize = 300;
const BAD_TOKEN: &str = "Worker token is not valid";

/// Why a Convex mutation did not return a value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CallError {
    /// The request never got a Convex answer: offline, timed out, or a server outage.
    Unreachable(String),
    /// Convex refused the Worker token.
    BadToken,
    /// Convex ran the call and it failed, with the message it gave.
    Rejected(String),
}

/// A Things Operation step that Convex handed to this Worker.
///
/// The app never looks inside it: the ids and step go back to Convex unchanged.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Claimed {
    job_id: Value,
    attempt: Value,
    pub(crate) step: Value,
}

/// What a snapshot sync reports back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Synced {
    pub(crate) waiting: u64,
    pub(crate) at: Option<SystemTime>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Reply {
    Success {
        value: Value,
    },
    Error {
        error_message: String,
        #[serde(default)]
        error_data: Value,
    },
}

#[derive(Debug, Serialize)]
struct Request<'call, A> {
    path: &'call str,
    args: &'call A,
    format: &'static str,
}

#[derive(Debug, Serialize)]
struct SyncArgs<'call> {
    token: &'call str,
    raw: &'call Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncValue {
    waiting: f64,
    synced_at: f64,
}

/// Blocking calls to the Convex HTTP API on behalf of the Things Worker.
#[derive(Debug)]
pub(crate) struct Convex {
    agent: ureq::Agent,
}

impl Convex {
    pub(crate) fn new() -> Self {
        Self {
            agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(10))
                .timeout(Duration::from_secs(60))
                .build(),
        }
    }

    pub(crate) fn sync(&self, token: &str, raw: &Value) -> Result<Synced, CallError> {
        let args = SyncArgs { token, raw };
        let value = self.mutation("planner/things:sync", token, &args)?;
        let synced: SyncValue = serde_json::from_value(value)
            .map_err(|error| CallError::Rejected(format!("unexpected sync reply: {error}")))?;
        Ok(Synced {
            waiting: count(synced.waiting),
            at: Duration::try_from_secs_f64(synced.synced_at / 1000.0)
                .ok()
                .and_then(|since| SystemTime::UNIX_EPOCH.checked_add(since)),
        })
    }

    pub(crate) fn claim(&self, token: &str) -> Result<Option<Claimed>, CallError> {
        let value = self.mutation(
            "planner/things:claimOperation",
            token,
            &json!({ "token": token }),
        )?;
        claimed(value)
    }

    pub(crate) fn advance(
        &self,
        token: &str,
        ran: &Claimed,
        output: &Value,
    ) -> Result<Option<Claimed>, CallError> {
        let args = json!({
            "token": token,
            "jobId": ran.job_id,
            "attempt": ran.attempt,
            "step": ran.step,
            "output": output,
        });
        let value = self.mutation("planner/things:advanceOperation", token, &args)?;
        claimed(value)
    }

    fn mutation(&self, path: &str, token: &str, args: &impl Serialize) -> Result<Value, CallError> {
        let body = Request {
            path,
            args,
            format: "json",
        };
        let response = match self
            .agent
            .post(&format!("{CONVEX_URL}/api/mutation"))
            .send_json(body)
        {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(transport)) => {
                return Err(CallError::Unreachable(transport.to_string()));
            }
        };
        let status = response.status();
        let text = response
            .into_string()
            .map_err(|error| CallError::Unreachable(error.to_string()))?;
        parse_reply(&text, token).unwrap_or_else(|| {
            Err(CallError::Unreachable(format!(
                "Convex answered HTTP {status} without a reply"
            )))
        })
    }
}

fn claimed(value: Value) -> Result<Option<Claimed>, CallError> {
    serde_json::from_value(value)
        .map_err(|error| CallError::Rejected(format!("unexpected operation: {error}")))
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "Convex sends counts as float64, and the cast saturates"
)]
fn count(number: f64) -> u64 {
    number.round() as u64
}

fn parse_reply(text: &str, token: &str) -> Option<Result<Value, CallError>> {
    let reply: Reply = serde_json::from_str(text).ok()?;
    Some(match reply {
        Reply::Success { value } => Ok(value),
        Reply::Error {
            error_message,
            error_data,
        } => {
            let message = error_data
                .as_str()
                .map_or_else(|| plain(&error_message), str::to_owned);
            if message.contains(BAD_TOKEN) {
                Err(CallError::BadToken)
            } else {
                Err(CallError::Rejected(redact(&message, token)))
            }
        }
    })
}

fn plain(message: &str) -> String {
    let line = message
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("[Request ID:"))
        .unwrap_or("Convex did not say why");
    let line = line.strip_prefix("Uncaught ").unwrap_or(line);
    line.strip_prefix("ConvexError: ")
        .unwrap_or(line)
        .to_owned()
}

fn redact(message: &str, token: &str) -> String {
    let clean = if token.is_empty() {
        message.to_owned()
    } else {
        message.replace(token, "[token]")
    };
    clean.chars().take(MESSAGE_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{CallError, Claimed, parse_reply};

    #[test]
    fn success_gives_the_value() {
        let got = parse_reply(r#"{"status":"success","value":{"waiting":2}}"#, "secret");
        assert_eq!(got, Some(Ok(json!({ "waiting": 2 }))), "a success reply");
    }

    #[test]
    fn a_missing_function_reads_plainly() {
        let text = r#"{"status":"error","errorMessage":"[Request ID: 0a4c] Server Error\nCould not find public function for 'planner/things:claimOperation'.\n"}"#;
        let got = parse_reply(text, "secret");
        let want = CallError::Rejected(
            "Could not find public function for 'planner/things:claimOperation'.".into(),
        );
        assert_eq!(got, Some(Err(want)), "a missing function");
    }

    #[test]
    fn a_refused_token_is_its_own_error() {
        let text = r#"{"status":"error","errorMessage":"[Request ID: 9b5e] Server Error\nUncaught ConvexError: This Worker token is not valid.\n    at workerForToken","errorData":"This Worker token is not valid."}"#;
        assert_eq!(
            parse_reply(text, "secret"),
            Some(Err(CallError::BadToken)),
            "a bad token"
        );
    }

    #[test]
    fn the_token_never_appears_in_a_message() {
        let text = r#"{"status":"error","errorMessage":"[Request ID: 4b95] Server Error\nArgumentValidationError: Object {token: \"hunter2\"} is wrong\n\nObject: {token: \"hunter2\"}"}"#;
        let Some(Err(CallError::Rejected(message))) = parse_reply(text, "hunter2") else {
            panic!("expected a rejection");
        };
        assert!(
            !message.contains("hunter2"),
            "message leaks the token: {message}"
        );
        assert_eq!(
            message, r#"ArgumentValidationError: Object {token: "[token]"} is wrong"#,
            "first line only"
        );
    }

    #[test]
    fn a_non_convex_body_is_not_a_reply() {
        assert_eq!(
            parse_reply("<html>502</html>", "secret"),
            None,
            "an HTML error page"
        );
    }

    #[test]
    fn a_claimed_step_round_trips_unchanged() {
        let sent = json!({ "jobId": "j1", "attempt": 2.0, "step": { "action": "read", "thingsId": "A1" } });
        let claimed: Claimed =
            serde_json::from_value(sent.clone()).expect("a claimed operation parses");
        assert_eq!(
            serde_json::to_value(&claimed).expect("serialises"),
            sent,
            "echoed unchanged"
        );
    }
}
