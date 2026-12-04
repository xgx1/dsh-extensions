//! Host HTTP routing and payload validation for `/plugins/dsh-sidebar-taskbar/done`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{DoneState, Error, MAX_ID_CHARS, MAX_IDS_PER_SET, Store};

/// Largest accepted HTTP request body in bytes (512 KiB).
pub const MAX_BODY_BYTES: usize = 512 * 1024;

/// One HTTP request forwarded from the Node host route to the Rust sidecar.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    /// HTTP method (e.g. `GET`, `PUT`).
    pub method: String,
    /// Raw `content-type` request header, if present.
    #[serde(default)]
    pub content_type: Option<String>,
    /// Raw UTF-8 request body (empty when omitted or `body_too_large` is set).
    #[serde(default)]
    pub body: String,
    /// Set by the Node transport shim when the raw body exceeded `MAX_BODY_BYTES`.
    #[serde(default)]
    pub body_too_large: bool,
}

/// One complete HTTP response produced by Rust for the Node host to write verbatim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpResponse {
    /// HTTP status code.
    pub status: u16,
    /// Ordered `[name, value]` response header pairs.
    pub headers: Vec<(String, String)>,
    /// Serialized response body.
    pub body: String,
}

fn json_response(status: u16, body: Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![
            (
                "content-type".to_owned(),
                "application/json; charset=utf-8".to_owned(),
            ),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: body.to_string(),
    }
}

fn is_json_content_type(content_type: Option<&str>) -> bool {
    let Some(raw) = content_type.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let media_type = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media_type == "application/json" {
        return true;
    }
    media_type.split_once('/').is_some_and(|(ty, sub)| {
        !ty.is_empty() && sub.ends_with("+json") && sub.len() > "+json".len()
    })
}

fn normalize_id_list(value: &Value) -> Option<Vec<String>> {
    let arr = value.as_array()?;
    if arr.len() > MAX_IDS_PER_SET {
        return None;
    }
    let mut seen = HashSet::with_capacity(arr.len());
    let mut normalized = Vec::with_capacity(arr.len());
    for item in arr {
        let raw = item.as_str()?;
        if raw.chars().any(char::is_control) {
            return None;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_ID_CHARS {
            return None;
        }
        if seen.insert(trimmed) {
            normalized.push(trimmed.to_owned());
        }
    }
    Some(normalized)
}

fn parse_done_body(body: &str) -> Result<DoneState, &'static str> {
    if body.trim().is_empty() {
        return Err("request body must be valid JSON");
    }
    let value: Value = serde_json::from_str(body).map_err(|_| "invalid JSON body")?;
    let Some(obj) = value.as_object() else {
        return Err("body must be { shown: string[], unread: string[] }");
    };
    let shown = obj
        .get("shown")
        .and_then(normalize_id_list)
        .ok_or("body must be { shown: string[], unread: string[] } with valid session IDs")?;
    let unread = obj
        .get("unread")
        .and_then(normalize_id_list)
        .ok_or("body must be { shown: string[], unread: string[] } with valid session IDs")?;
    Ok(DoneState { shown, unread })
}

/// Dispatch one HTTP request against `store`, returning either a complete HTTP
/// response (including 4xx client errors) or a store/IO error for the host to
/// log and sanitize as 500.
pub fn handle_http(store: &mut Store, req: &HttpRequest) -> Result<HttpResponse, Error> {
    match req.method.as_str() {
        "GET" => {
            let state = store.read()?;
            Ok(json_response(
                200,
                json!({ "shown": state.shown, "unread": state.unread }),
            ))
        }
        "PUT" => {
            if req.body_too_large || req.body.len() > MAX_BODY_BYTES {
                return Ok(json_response(
                    413,
                    json!({ "error": "request body is too large" }),
                ));
            }
            if !is_json_content_type(req.content_type.as_deref()) {
                return Ok(json_response(
                    415,
                    json!({ "error": "content-type must be application/json" }),
                ));
            }
            let state = match parse_done_body(&req.body) {
                Ok(state) => state,
                Err(msg) => return Ok(json_response(400, json!({ "error": msg }))),
            };
            store.write(&state)?;
            Ok(json_response(200, json!({ "ok": true })))
        }
        _ => Ok(HttpResponse {
            status: 405,
            headers: vec![
                ("allow".to_owned(), "GET, PUT".to_owned()),
                (
                    "content-type".to_owned(),
                    "application/json; charset=utf-8".to_owned(),
                ),
                ("cache-control".to_owned(), "no-store".to_owned()),
            ],
            body: json!({ "error": "method not allowed" }).to_string(),
        }),
    }
}
