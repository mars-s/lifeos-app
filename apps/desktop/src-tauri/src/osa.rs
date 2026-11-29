use std::{
    io::Write,
    process::{Command, Stdio},
};

use serde_json::{Value, json};

const READER: &str = include_str!("../../../things-sync/jxa/read-things.js");
const APPLIER: &str = include_str!("../../../things-sync/jxa/apply-operation.js");
const STDERR_CHARS: usize = 500;

/// Reads every list in Things with `read-things.js` and returns its JSON.
///
/// # Errors
///
/// Returns what went wrong, in plain words, when Things cannot be read.
pub(crate) fn read_things() -> Result<Value, String> {
    let stdout = run(READER, None).map_err(|stderr| plain(&stderr))?;
    serde_json::from_slice(&stdout)
        .map_err(|error| format!("Things sent back something that is not JSON: {error}"))
}

/// Runs one Things Operation step with `apply-operation.js` and returns its output.
///
/// A failed run becomes `{"kind":"failed","message":...}`, so Convex always gets an output.
pub(crate) fn apply(step: &Value) -> Value {
    output_of(run(APPLIER, Some(&step.to_string())))
}

/// Turns osascript's error text into the sentence a person would say, such as "Things is not running".
pub(crate) fn plain(stderr: &str) -> String {
    let trimmed = stderr.trim();
    let message = trimmed.strip_prefix("execution error: ").unwrap_or(trimmed);
    let last = message.rsplit("Error: ").next().unwrap_or_default();
    let without_code = match last.rsplit_once(" (-") {
        Some((text, code))
            if code
                .trim_end_matches(')')
                .chars()
                .all(|c| c.is_ascii_digit()) =>
        {
            text
        }
        _ => last,
    };
    let text = without_code.trim();
    if text.is_empty() {
        "osascript failed without saying why".to_owned()
    } else {
        text.to_owned()
    }
}

fn run(script: &str, argument: Option<&str>) -> Result<Vec<u8>, String> {
    let mut command = Command::new("osascript");
    command.args(["-l", "JavaScript", "-"]).args(argument);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("osascript did not start: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(script.as_bytes())
            .map_err(|error| format!("osascript did not take the script: {error}"))?;
    }
    let finished = child
        .wait_with_output()
        .map_err(|error| format!("osascript did not finish: {error}"))?;
    if finished.status.success() {
        Ok(finished.stdout)
    } else {
        Err(String::from_utf8_lossy(&finished.stderr).into_owned())
    }
}

fn output_of(ran: Result<Vec<u8>, String>) -> Value {
    let failure = match ran {
        Ok(stdout) => match serde_json::from_slice(&stdout) {
            Ok(output) => return output,
            Err(_) => String::from_utf8_lossy(&stdout).into_owned(),
        },
        Err(stderr) => stderr,
    };
    let message: String = failure.trim().chars().take(STDERR_CHARS).collect();
    json!({ "kind": "failed", "message": message })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{output_of, plain};

    #[test]
    fn json_stdout_is_the_output() {
        let got = output_of(Ok(br#"{"kind":"created","thingsId":"A1"}"#.to_vec()));
        assert_eq!(
            got,
            json!({ "kind": "created", "thingsId": "A1" }),
            "JSON stdout"
        );
    }

    #[test]
    fn a_failed_run_becomes_a_failed_output() {
        let got = output_of(Err(
            "execution error: Error: Things is not running (-2700)\n".into(),
        ));
        let want = json!({ "kind": "failed", "message": "execution error: Error: Things is not running (-2700)" });
        assert_eq!(got, want, "stderr kept, trimmed");
    }

    #[test]
    fn stdout_that_is_not_json_fails_too() {
        let got = output_of(Ok(b"hello".to_vec()));
        assert_eq!(
            got,
            json!({ "kind": "failed", "message": "hello" }),
            "not JSON"
        );
    }

    #[test]
    fn the_message_is_capped() {
        let got = output_of(Err("x".repeat(900)));
        let message = got["message"].as_str().expect("a message");
        assert_eq!(message.len(), 500, "capped at 500 characters");
    }

    #[test]
    fn osascript_errors_read_plainly() {
        for (stderr, want) in [
            (
                "execution error: Error: Error: Things is not running (-2700)\n",
                "Things is not running",
            ),
            (
                "execution error: Not authorised to send Apple events to Things3. (-1743)",
                "Not authorised to send Apple events to Things3.",
            ),
            ("", "osascript failed without saying why"),
        ] {
            assert_eq!(plain(stderr), want, "stderr {stderr:?}");
        }
    }
}
