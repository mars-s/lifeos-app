//! Forwards one request from the webview to Anytype's local API, with its key from 1Password.

use std::{collections::BTreeMap, path::Path, process::Command, sync::Mutex};

use serde::{Deserialize, Serialize};

use crate::convex::{self, Token};

const ANYTYPE_URL: &str = "http://127.0.0.1:31009";
const OP_ACCOUNT: &str = "my.1password.eu";
const KEY_REFERENCE: &str = "op://Personal/mtz3ryfiahcjmzekp7icxrqazi/password";
const OP_PATHS: [&str; 3] = [
    "/run/current-system/sw/bin/op",
    "/opt/homebrew/bin/op",
    "/usr/local/bin/op",
];
const UNAUTHORISED: u16 = 401;
const SPEC_PATH: &str = "/docs/openapi.json";
const API_PREFIX: &str = "/v2";
const HEX: &[u8; 16] = b"0123456789ABCDEF";
const NO_KEY: &str = "Could not read the Anytype API key from 1Password: the item \"LifeOS Anytype API key\" in the Personal vault of my.1password.eu. Unlock 1Password and check Settings, Developer, Integrate with 1Password CLI";

static KEY: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum Method {
    Get,
    Post,
    Patch,
    Delete,
}

impl Method {
    fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
        }
    }
}

/// One call from the webview. `body` is JSON text, sent as is.
#[derive(Debug, Deserialize)]
pub(crate) struct Request {
    method: Method,
    path: String,
    #[serde(default)]
    query: BTreeMap<String, String>,
    #[serde(default)]
    body: Option<String>,
}

/// Anytype's reply, whatever its status, so the caller sees Anytype's own error envelope.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Response {
    status: u16,
    body: String,
}

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Spec,
    Api(Call),
}

#[derive(Debug, PartialEq, Eq)]
struct Call {
    method: Method,
    target: String,
    body: Option<String>,
}

#[derive(Debug)]
enum Outgoing {
    Spec,
    Api { call: Call, key: Token },
}

/// Sends one request to Anytype on this Mac and returns its status and body.
#[tauri::command]
pub(crate) async fn anytype_request(request: Request) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let outgoing = match route(request)? {
            Route::Spec => Outgoing::Spec,
            Route::Api(call) => Outgoing::Api {
                call,
                key: read_key()?,
            },
        };
        let response = send(ANYTYPE_URL, &outgoing)?;
        if response.status == UNAUTHORISED {
            forget_key();
        }
        Ok(response)
    })
    .await
    .map_err(|error| format!("the Anytype request stopped early: {error}"))?
}

fn read_key() -> Result<Token, String> {
    let mut cached = KEY
        .lock()
        .map_err(|_| "the Anytype key cache broke".to_owned())?;
    if let Some(key) = cached.as_ref() {
        return Ok(Token::new(key.clone()));
    }
    let key = key_from_1password()?;
    *cached = Some(key.clone());
    Ok(Token::new(key))
}

fn forget_key() {
    if let Ok(mut cached) = KEY.lock() {
        *cached = None;
    }
}

fn key_from_1password() -> Result<String, String> {
    let op = OP_PATHS
        .into_iter()
        .find(|path| Path::new(path).exists())
        .ok_or_else(|| format!("{NO_KEY}. The 1Password CLI (op) is not installed"))?;
    let output = Command::new(op)
        .args([
            "read",
            "--no-newline",
            "--account",
            OP_ACCOUNT,
            KEY_REFERENCE,
        ])
        .output()
        .map_err(|error| format!("{NO_KEY}. Could not run op: {error}"))?;
    let key = String::from_utf8(output.stdout).unwrap_or_default();
    if output.status.success() && !key.trim().is_empty() {
        return Ok(key.trim().to_owned());
    }
    let reason = String::from_utf8_lossy(&output.stderr);
    Err(convex::cap(&format!(
        "{NO_KEY}. op said: {}",
        reason.trim()
    )))
}

fn route(
    Request {
        method,
        path,
        query,
        body,
    }: Request,
) -> Result<Route, String> {
    if path == SPEC_PATH {
        return if method == Method::Get && query.is_empty() && body.is_none() {
            Ok(Route::Spec)
        } else {
            Err(format!(
                "{SPEC_PATH} takes only a GET, with no query and no body"
            ))
        };
    }
    if !api_path(&path) {
        return Err(convex::cap(&format!(
            "Anytype requests go to {SPEC_PATH} or {API_PREFIX}/<segment>..., not {path}"
        )));
    }
    if body.is_some() && matches!(method, Method::Get | Method::Delete) {
        return Err(format!("a {} request takes no body", method.as_str()));
    }
    if body.as_deref().is_some_and(|text| text.contains('\0')) {
        return Err("the body holds a NUL character".to_owned());
    }
    let mut target = path;
    for (index, (name, value)) in query.iter().enumerate() {
        if !is_query_name(name) {
            return Err(convex::cap(&format!(
                "{name:?} is not a query name Anytype takes"
            )));
        }
        target.push(if index == 0 { '?' } else { '&' });
        target.push_str(name);
        target.push('=');
        percent_encode_into(&mut target, value);
    }
    Ok(Route::Api(Call {
        method,
        target,
        body,
    }))
}

fn api_path(path: &str) -> bool {
    path.strip_prefix(API_PREFIX)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|rest| rest.split('/').all(is_segment))
}

fn is_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte))
}

fn is_query_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn percent_encode_into(target: &mut String, value: &str) {
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            target.push(char::from(byte));
        } else {
            target.push('%');
            target.push(char::from(HEX[usize::from(byte >> 4)]));
            target.push(char::from(HEX[usize::from(byte & 0x0F)]));
        }
    }
}

fn send(base: &str, outgoing: &Outgoing) -> Result<Response, String> {
    let (method, target, config, key) = match outgoing {
        Outgoing::Spec => (Method::Get, SPEC_PATH, String::new(), None),
        Outgoing::Api { call, key } => (
            call.method,
            call.target.as_str(),
            config(call, key),
            Some(key),
        ),
    };
    let tidy = |message: &str| match key {
        Some(key) => convex::redact(message, key),
        None => convex::cap(message),
    };
    let output = convex::run_with_stdin(
        Command::new("/usr/bin/curl")
            .args([
                "--disable",
                "--silent",
                "--show-error",
                "--globoff",
                "--connect-timeout",
                "3",
                "--max-time",
                "20",
                "--write-out",
                "\n%{http_code}",
                "--config",
                "-",
                "-X",
                method.as_str(),
            ])
            .arg(format!("{base}{target}")),
        &config,
    )
    .map_err(|stderr| tidy(&format!("could not reach Anytype: {stderr}")))?;
    response(&output).ok_or_else(|| tidy("Anytype sent a reply LifeOS could not read"))
}

fn config(call: &Call, key: &Token) -> String {
    let authorization = escape(&format!("Authorization: Bearer {}", key.secret()));
    match &call.body {
        None => format!("header = \"{authorization}\"\n"),
        Some(body) => format!(
            "header = \"{authorization}\"\nheader = \"Content-Type: application/json\"\nheader = \"Expect:\"\ndata-raw = \"{}\"\n",
            escape(body)
        ),
    }
}

fn escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            other => escaped.push(other),
        }
    }
    escaped
}

fn response(output: &[u8]) -> Option<Response> {
    let split = output.iter().rposition(|&byte| byte == b'\n')?;
    let (body, status) = output.split_at(split);
    let status = std::str::from_utf8(status.get(1..)?).ok()?.parse().ok()?;
    let body = String::from_utf8(body.to_vec()).ok()?;
    Some(Response { status, body })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{Call, Outgoing, Response, Route, route, send};
    use crate::convex::{
        Token,
        tests::{Received, one_request_server_with},
    };

    fn parsed(request: Value) -> Result<Route, String> {
        let request = serde_json::from_value(request).map_err(|error| error.to_string())?;
        route(request)
    }

    fn call(request: &Value) -> Call {
        match parsed(request.clone()) {
            Ok(Route::Api(call)) => call,
            other => panic!("{request} is an API call, not {other:?}"),
        }
    }

    #[test]
    fn only_the_spec_and_plain_v2_paths_are_allowed() {
        for (request, allowed) in [
            (json!({ "method": "GET", "path": "/v2/spaces" }), true),
            (
                json!({ "method": "GET", "path": "/v2/spaces/bafy.A-1_~z/objects" }),
                true,
            ),
            (
                json!({ "method": "POST", "path": "/v2/spaces", "body": "{}" }),
                true,
            ),
            (
                json!({ "method": "PATCH", "path": "/v2/spaces/s/objects/o", "body": "{}" }),
                true,
            ),
            (
                json!({ "method": "DELETE", "path": "/v2/spaces/s/objects/o", "body": null }),
                true,
            ),
            (json!({ "method": "POST", "path": "/v2/spaces" }), true),
            (
                json!({ "method": "GET", "path": "/v2/search", "query": { "limit": "1" } }),
                true,
            ),
            (
                json!({ "method": "GET", "path": "/docs/openapi.json" }),
                true,
            ),
            (
                json!({ "method": "GET", "path": "/docs/openapi.json", "query": {}, "body": null }),
                true,
            ),
            (json!({ "method": "GET", "path": "/v2" }), false),
            (json!({ "method": "GET", "path": "/v2/" }), false),
            (json!({ "method": "GET", "path": "/v2/spaces/" }), false),
            (json!({ "method": "GET", "path": "/v2//spaces" }), false),
            (json!({ "method": "GET", "path": "/v2/./spaces" }), false),
            (json!({ "method": "GET", "path": "/v2/../docs" }), false),
            (json!({ "method": "GET", "path": "/v2/spaces/.." }), false),
            (
                json!({ "method": "GET", "path": "/v2/%2e%2e/spaces" }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/v2/spaces?limit=1" }),
                false,
            ),
            (json!({ "method": "GET", "path": "/v2/spaces#top" }), false),
            (json!({ "method": "GET", "path": "/v2/sp aces" }), false),
            (json!({ "method": "GET", "path": "/v2/caf\u{e9}" }), false),
            (json!({ "method": "GET", "path": "/v1/spaces" }), false),
            (json!({ "method": "GET", "path": "/v2x/spaces" }), false),
            (json!({ "method": "GET", "path": "v2/spaces" }), false),
            (
                json!({ "method": "GET", "path": "/docs/openapi.json/" }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/docs/openapi.json", "query": { "a": "b" } }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/docs/openapi.json", "body": "{}" }),
                false,
            ),
            (
                json!({ "method": "POST", "path": "/docs/openapi.json" }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/v2/spaces", "body": "{}" }),
                false,
            ),
            (
                json!({ "method": "DELETE", "path": "/v2/spaces/s", "body": "" }),
                false,
            ),
            (
                json!({ "method": "POST", "path": "/v2/spaces", "body": "{\"a\":\"\u{0}\"}" }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/v2/search", "query": { "a-b": "1" } }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/v2/search", "query": { "": "1" } }),
                false,
            ),
            (
                json!({ "method": "GET", "path": "/v2/search", "query": { "a&b": "1" } }),
                false,
            ),
            (json!({ "method": "PUT", "path": "/v2/spaces" }), false),
            (json!({ "method": "get", "path": "/v2/spaces" }), false),
            (json!({ "method": "GET" }), false),
        ] {
            assert_eq!(parsed(request.clone()).is_ok(), allowed, "{request}");
        }
    }

    #[test]
    fn query_values_are_percent_encoded_in_name_order() {
        let call = call(&json!({
            "method": "GET",
            "path": "/v2/search",
            "query": { "q": "caf\u{e9} & =/?#%+", "limit": "10", "empty": "" },
        }));
        assert_eq!(
            call.target, "/v2/search?empty=&limit=10&q=caf%C3%A9%20%26%20%3D%2F%3F%23%25%2B",
            "the target"
        );
    }

    #[test]
    fn an_api_call_carries_the_key_and_the_body_byte_for_byte() {
        let (url, server) = one_request_server_with("201 Created", r#"{"object":{"id":"o1"}}"#);
        let body = "{\"name\":\"say \\\"hi\\\" C:\\\\temp\",\n\r\t\"note\":\"caf\u{e9} \u{6771}\u{4eac} \u{1f343}\"}";
        let outgoing = Outgoing::Api {
            call: call(&json!({
                "method": "POST",
                "path": "/v2/spaces/s1/objects",
                "query": { "name": "a b" },
                "body": body,
            })),
            key: Token::new("k\"e\\y\tx".into()),
        };
        let reply = send(&url, &outgoing).expect("curl reaches the local server");
        let Received {
            head,
            body: received,
        } = server.join().expect("the server thread");
        assert_eq!(
            head[0], "POST /v2/spaces/s1/objects?name=a%20b HTTP/1.1",
            "the request line"
        );
        assert!(
            head.contains(&"Authorization: Bearer k\"e\\y\tx".to_owned()),
            "the key arrives unchanged: {head:?}"
        );
        assert!(
            head.contains(&"Content-Type: application/json".to_owned()),
            "the body is JSON: {head:?}"
        );
        assert_eq!(received, body.as_bytes(), "the body arrives byte for byte");
        assert_eq!(
            reply,
            Response {
                status: 201,
                body: r#"{"object":{"id":"o1"}}"#.into()
            },
            "the reply"
        );
    }

    #[test]
    fn the_spec_fetch_sends_no_key() {
        let (url, server) = one_request_server_with("200 OK", r#"{"openapi":"3.0.1"}"#);
        let reply = send(&url, &Outgoing::Spec).expect("curl reaches the local server");
        let Received { head, body } = server.join().expect("the server thread");
        assert_eq!(
            head[0], "GET /docs/openapi.json HTTP/1.1",
            "the request line"
        );
        assert!(
            !head
                .iter()
                .any(|line| line.to_lowercase().starts_with("authorization:")),
            "no Authorization header: {head:?}"
        );
        assert!(body.is_empty(), "no body");
        assert_eq!(reply.status, 200, "the status");
        assert_eq!(reply.body, r#"{"openapi":"3.0.1"}"#, "the spec");
    }

    #[test]
    fn an_anytype_error_comes_back_as_a_response() {
        let envelope =
            r#"{"object":"error","status":404,"code":"not_found","message":"no object"}"#;
        let (url, server) = one_request_server_with("404 Not Found", envelope);
        let outgoing = Outgoing::Api {
            call: call(&json!({ "method": "GET", "path": "/v2/spaces/s/objects/missing" })),
            key: Token::new("secret".into()),
        };
        let reply = send(&url, &outgoing);
        let Received { head, .. } = server.join().expect("the server thread");
        assert_eq!(
            head[0], "GET /v2/spaces/s/objects/missing HTTP/1.1",
            "the request line"
        );
        assert!(
            !head
                .iter()
                .any(|line| line.to_lowercase().starts_with("content-type:")),
            "no body, so no Content-Type: {head:?}"
        );
        assert_eq!(
            reply,
            Ok(Response {
                status: 404,
                body: envelope.into()
            }),
            "the envelope"
        );
    }

    #[test]
    fn the_key_never_appears_in_an_error() {
        let get = || call(&json!({ "method": "GET", "path": "/v2/spaces" }));
        let closed = Outgoing::Api {
            call: get(),
            key: Token::new("hunter2".into()),
        };
        let Err(reason) = send("http://127.0.0.1:1", &closed) else {
            panic!("nothing listens on port 1");
        };
        assert!(
            reason.starts_with("could not reach Anytype"),
            "names the failure: {reason}"
        );
        assert!(!reason.contains("hunter2"), "no key: {reason}");

        let named = Outgoing::Api {
            call: get(),
            key: Token::new("hunter2".into()),
        };
        let Err(reason) = send("http://hunter2.invalid", &named) else {
            panic!("an .invalid host never resolves");
        };
        assert!(reason.contains("[token]"), "the key is redacted: {reason}");
        assert!(!reason.contains("hunter2"), "no key: {reason}");
    }

    #[test]
    fn the_key_never_prints() {
        let outgoing = Outgoing::Api {
            call: call(&json!({ "method": "GET", "path": "/v2/spaces" })),
            key: Token::new("hunter2".into()),
        };
        let printed = format!("{outgoing:?}");
        assert!(!printed.contains("hunter2"), "the Debug form: {printed}");
    }
}
