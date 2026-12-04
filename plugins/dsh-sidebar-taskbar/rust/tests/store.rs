//! Store, protocol, trust-boundary, and real binary CLI/IPC behaviour.

use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Barrier};
use std::thread;

use dsh_sidebar_taskbar_core::{
    DoneState, HttpRequest, LineRead, MAX_BODY_BYTES, MAX_ID_CHARS, MAX_IDS_PER_SET,
    MAX_LINE_BYTES, Store, handle_http, read_bounded_line, step,
};
use tempfile::tempdir;

const BIN: &str = env!("CARGO_BIN_EXE_dsh-sidebar-taskbar-core");

fn state(shown: &[&str], unread: &[&str]) -> DoneState {
    DoneState {
        shown: shown.iter().map(|id| id.to_string()).collect(),
        unread: unread.iter().map(|id| id.to_string()).collect(),
    }
}

fn sorted(mut ids: Vec<String>) -> Vec<String> {
    ids.sort();
    ids
}

fn response(line: &str) -> serde_json::Value {
    serde_json::from_str(line).expect("protocol answer is JSON")
}

#[test]
fn writes_then_reads_back() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("home/taskbar.db")).expect("open creates parent");
    store.write(&state(&["a", "b"], &["b"])).expect("write");
    let read = store.read().expect("read");
    assert_eq!(sorted(read.shown), vec!["a".to_string(), "b".to_string()]);
    assert_eq!(sorted(read.unread), vec!["b".to_string()]);
}

#[test]
fn write_replaces_the_whole_table() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("taskbar.db")).expect("open");
    store.write(&state(&["old-a", "old-b"], &["old-b"])).expect("first write");
    store.write(&state(&["new-a"], &[])).expect("second write");
    let read = store.read().expect("read");
    assert!(read.unread.is_empty(), "dropped rows must not keep flags: {read:?}");
    assert_eq!(sorted(read.shown), vec!["new-a".to_string()]);
}

#[test]
fn survives_a_close_and_reopen() {
    let dir = tempdir().expect("temp dir");
    let path = dir.path().join("taskbar.db");
    {
        let mut store = Store::open(&path).expect("open");
        store.write(&state(&["kept"], &["kept"])).expect("write");
    }
    let store = Store::open(Path::new(&path)).expect("reopen");
    let read = store.read().expect("read after reopen");
    assert_eq!(sorted(read.shown), vec!["kept".to_string()]);
    assert_eq!(sorted(read.unread), vec!["kept".to_string()]);
}

#[test]
fn bad_lines_answer_ok_false_and_the_store_keeps_working() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("taskbar.db")).expect("open");
    store.write(&state(&["a"], &[])).expect("write");

    let broken = step(&mut store, "this is not json");
    assert!(!broken.exit);
    assert_eq!(response(&broken.response)["ok"], false, "{}", broken.response);

    let unknown = step(&mut store, r#"{"cmd":"nope"}"#);
    assert!(!unknown.exit);
    assert_eq!(response(&unknown.response)["ok"], false, "{}", unknown.response);

    let read = step(&mut store, r#"{"cmd":"read"}"#);
    let answer = response(&read.response);
    assert_eq!(answer["ok"], true, "{}", read.response);
    assert_eq!(answer["shown"], serde_json::json!(["a"]));

    let close = step(&mut store, r#"{"cmd":"close"}"#);
    assert!(close.exit);
    assert_eq!(response(&close.response)["ok"], true, "{}", close.response);
}

#[test]
fn validates_id_bounds_at_rust_trust_boundary() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("taskbar.db")).expect("open");

    // Empty and whitespace-only IDs rejected.
    assert!(store.write(&state(&[""], &[])).is_err());
    assert!(store.write(&state(&["   "], &[])).is_err());
    assert!(store.write(&state(&[], &[""])).is_err());

    // Control characters rejected.
    assert!(store.write(&state(&["bad\nid"], &[])).is_err());
    assert!(store.write(&state(&["bad\0id"], &[])).is_err());
    assert!(store.write(&state(&[], &["bad\tid"])).is_err());

    // Oversize ID (> MAX_ID_CHARS) rejected, exact boundary accepted.
    let max_id = "x".repeat(MAX_ID_CHARS);
    let too_long_id = "x".repeat(MAX_ID_CHARS + 1);
    assert!(store.write(&DoneState { shown: vec![too_long_id], unread: vec![] }).is_err());
    assert!(store.write(&DoneState { shown: vec![max_id], unread: vec![] }).is_ok());

    // Too many IDs (> MAX_IDS_PER_SET) rejected, exact boundary accepted.
    let ok_ids: Vec<String> = (0..MAX_IDS_PER_SET).map(|i| format!("s-{i}")).collect();
    assert!(store.write(&DoneState { shown: ok_ids.clone(), unread: vec![] }).is_ok());
    let mut too_many = ok_ids;
    too_many.push("overflow".to_string());
    assert!(store.write(&DoneState { shown: too_many, unread: vec![] }).is_err());
}

#[test]
fn concurrent_writers_succeed_under_busy_timeout() {
    let dir = tempdir().expect("temp dir");
    let path = dir.path().join("concurrent.db");
    // Initialize schema first.
    let _init = Store::open(&path).expect("init open");

    let threads = 4;
    let barrier = Arc::new(Barrier::new(threads));
    let mut handles = Vec::new();
    for t in 0..threads {
        let p = path.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let mut s = Store::open(&p).expect("thread open");
            b.wait();
            for i in 0..25 {
                let id = format!("t{t}-i{i}");
                s.write(&DoneState { shown: vec![id.clone()], unread: vec![id] })
                    .expect("concurrent write succeeds with busy_timeout");
                let _ = s.read().expect("concurrent read");
            }
        }));
    }
    for h in handles {
        h.join().expect("worker thread panicked");
    }
    let final_store = Store::open(&path).expect("final open");
    let final_state = final_store.read().expect("final read");
    assert_eq!(final_state.shown.len(), 1);
}

#[test]
fn read_bounded_line_enforces_cap_and_propagates_io_error() {
    let input = b"hello\n0123456789abcdef\nok\n";
    let mut cursor = io::Cursor::new(&input[..]);
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Line("hello".to_string()));
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::TooLong);
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Line("ok".to_string()));
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Eof);

    struct FailingReader;
    impl Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "simulated io error"))
        }
    }
    impl BufRead for FailingReader {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            Err(io::Error::other("simulated fill_buf failure"))
        }
        fn consume(&mut self, _amt: usize) {}
    }
    let mut failing = FailingReader;
    assert!(read_bounded_line(&mut failing, 64).is_err());
}

#[test]
fn binary_missing_arg_exits_2_on_stderr_only() {
    let output = Command::new(BIN).output().expect("spawn binary");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty(), "stdout must stay empty: {:?}", String::from_utf8_lossy(&output.stdout));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("usage:"), "stderr should explain usage: {stderr}");
}

#[test]
fn binary_open_failure_writes_stderr_not_stdout_and_exits_2() {
    let dir = tempdir().expect("temp dir");
    // Passing an existing directory as the SQLite DB path forces open failure.
    let output = Command::new(BIN).arg(dir.path()).output().expect("spawn binary");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty(), "stdout must never be poisoned: {:?}", String::from_utf8_lossy(&output.stdout));
    assert!(!output.stderr.is_empty(), "stderr should describe open failure");
}

#[test]
fn binary_clean_eof_exits_0() {
    let dir = tempdir().expect("temp dir");
    let db = dir.path().join("eof.db");
    let mut child = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wait binary");
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stdout.is_empty());
}

#[test]
fn binary_round_trip_oversize_line_and_close_exits_0() {
    let dir = tempdir().expect("temp dir");
    let db = dir.path().join("ipc.db");
    let mut child = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");

    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, r#"{{"cmd":"write","shown":["s1"],"unread":["s1"]}}"#).expect("write");
    // Oversize line (> 1 MiB) should yield ok:false without wedging subsequent commands.
    let huge = "a".repeat(MAX_LINE_BYTES + 64);
    writeln!(stdin, "{huge}").expect("write huge");
    // Invalid IDs should yield ok:false without corrupting existing data.
    writeln!(stdin, r#"{{"cmd":"write","shown":["bad\nid"],"unread":[]}}"#).expect("write bad");
    writeln!(stdin, r#"{{"cmd":"read"}}"#).expect("read");
    writeln!(stdin, r#"{{"cmd":"close"}}"#).expect("close");
    drop(stdin);

    let output = child.wait_with_output().expect("wait binary");
    assert_eq!(output.status.code(), Some(0), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let lines: Vec<serde_json::Value> = stdout.lines().map(response).collect();
    assert_eq!(lines.len(), 5, "lines: {lines:?}");
    assert_eq!(lines[0]["ok"], true);
    assert_eq!(lines[1]["ok"], false);
    assert_eq!(lines[2]["ok"], false);
    assert_eq!(lines[3]["ok"], true);
    assert_eq!(lines[3]["shown"], serde_json::json!(["s1"]));
    assert_eq!(lines[4]["ok"], true);
}

#[cfg(unix)]
#[test]
fn binary_exits_nonzero_on_genuine_stdin_io_error() {
    let dir = tempdir().expect("temp dir");
    let db = dir.path().join("ioerr.db");
    // Reading from a directory FD triggers EISDIR on Linux.
    let dir_fd = std::fs::File::open(dir.path()).expect("open dir");
    let output = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::from(dir_fd))
        .output()
        .expect("spawn binary");
    assert_eq!(output.status.code(), Some(1), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn put_req(content_type: Option<&str>, body: impl Into<String>) -> HttpRequest {
    HttpRequest {
        method: "PUT".to_owned(),
        content_type: content_type.map(str::to_owned),
        body: body.into(),
        body_too_large: false,
    }
}

#[test]
fn http_get_and_put_round_trip_trims_and_deduplicates() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("http.db")).expect("open");

    let initial = handle_http(&mut store, &HttpRequest { method: "GET".to_owned(), ..Default::default() })
        .expect("initial GET");
    assert_eq!(initial.status, 200);
    assert_eq!(header(&initial.headers, "content-type"), Some("application/json; charset=utf-8"));
    assert_eq!(header(&initial.headers, "cache-control"), Some("no-store"));
    assert_eq!(response(&initial.body), serde_json::json!({ "shown": [], "unread": [] }));

    let put = handle_http(
        &mut store,
        &put_req(
            Some("application/json; charset=utf-8"),
            r#"{"shown":["  s1  ","s1","s2"],"unread":["s2"," s2 "]}"#, 
        ),
    )
    .expect("PUT");
    assert_eq!(put.status, 200);
    assert_eq!(header(&put.headers, "cache-control"), Some("no-store"));
    assert_eq!(response(&put.body), serde_json::json!({ "ok": true }));

    let after = handle_http(&mut store, &HttpRequest { method: "GET".to_owned(), ..Default::default() })
        .expect("after GET");
    assert_eq!(after.status, 200);
    let body = response(&after.body);
    let shown: Vec<String> = serde_json::from_value(body["shown"].clone()).expect("shown");
    let unread: Vec<String> = serde_json::from_value(body["unread"].clone()).expect("unread");
    assert_eq!(sorted(shown), vec!["s1".to_owned(), "s2".to_owned()]);
    assert_eq!(sorted(unread), vec!["s2".to_owned()]);

    // Omitted, empty, uppercase, and +json content-types are all accepted on PUT.
    for ct in [None, Some(""), Some("  "), Some("APPLICATION/JSON"), Some("application/merge-patch+json; charset=utf-8")] {
        let res = handle_http(&mut store, &put_req(ct, r#"{"shown":["ok"],"unread":[]}"#))
            .expect("valid ct PUT");
        assert_eq!(res.status, 200, "expected 200 for content-type {ct:?}");
    }
}

#[test]
fn http_unsupported_methods_return_405_with_allow_header() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("http405.db")).expect("open");

    for method in ["POST", "DELETE", "PATCH", "HEAD", ""] {
        let res = handle_http(&mut store, &HttpRequest { method: method.to_owned(), ..Default::default() })
            .expect("405");
        assert_eq!(res.status, 405, "method={method}");
        assert_eq!(header(&res.headers, "allow"), Some("GET, PUT"));
        assert_eq!(header(&res.headers, "content-type"), Some("application/json; charset=utf-8"));
        assert_eq!(header(&res.headers, "cache-control"), Some("no-store"));
        assert_eq!(response(&res.body), serde_json::json!({ "error": "method not allowed" }));
    }
}

#[test]
fn http_put_non_json_content_type_returns_415() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("http415.db")).expect("open");
    store.write(&state(&["kept"], &[])).expect("seed");

    for ct in ["text/plain", "text/html; charset=utf-8", "text/plain; x=application/json", "+json", "application/+json"] {
        let res = handle_http(&mut store, &put_req(Some(ct), r#"{"shown":["a"],"unread":[]}"#))
            .expect("415");
        assert_eq!(res.status, 415, "ct={ct}");
        assert_eq!(header(&res.headers, "content-type"), Some("application/json; charset=utf-8"));
        assert_eq!(header(&res.headers, "cache-control"), Some("no-store"));
    }
    assert_eq!(store.read().expect("read").shown, vec!["kept".to_owned()]);
}

#[test]
fn http_put_invalid_json_schema_and_ids_return_400() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("http400.db")).expect("open");
    store.write(&state(&["kept"], &["kept"])).expect("seed");

    let too_long_ascii = "x".repeat(MAX_ID_CHARS + 1);
    let too_long_unicode = "中".repeat(MAX_ID_CHARS + 1);
    let too_many_unique: Vec<String> = (0..=MAX_IDS_PER_SET).map(|i| format!("id-{i}")).collect();
    let too_many_dups: Vec<&str> = vec!["dup"; MAX_IDS_PER_SET + 1];

    let bad_bodies = vec![
        String::new(),
        "   ".to_owned(),
        "{not json".to_owned(),
        "[]".to_owned(),
        "null".to_owned(),
        "123".to_owned(),
        serde_json::json!({ "shown": [] }).to_string(),
        serde_json::json!({ "unread": [] }).to_string(),
        serde_json::json!({ "shown": "not-array", "unread": [] }).to_string(),
        serde_json::json!({ "shown": [123], "unread": [] }).to_string(),
        serde_json::json!({ "shown": [""], "unread": [] }).to_string(),
        serde_json::json!({ "shown": ["   "], "unread": [] }).to_string(),
        serde_json::json!({ "shown": ["bad\nid"], "unread": [] }).to_string(),
        serde_json::json!({ "shown": ["\ns1"], "unread": [] }).to_string(),
        serde_json::json!({ "shown": ["bad\0id"], "unread": [] }).to_string(),
        serde_json::json!({ "shown": [], "unread": ["bad\tid"] }).to_string(),
        serde_json::json!({ "shown": [too_long_ascii], "unread": [] }).to_string(),
        serde_json::json!({ "shown": [too_long_unicode], "unread": [] }).to_string(),
        serde_json::json!({ "shown": too_many_unique, "unread": [] }).to_string(),
        serde_json::json!({ "shown": too_many_dups, "unread": [] }).to_string(),
    ];

    for body in bad_bodies {
        let res = handle_http(&mut store, &put_req(Some("application/json"), &body)).expect("400");
        assert_eq!(res.status, 400, "expected 400 for {body}");
        assert!(response(&res.body)["error"].is_string());
    }
    // Store state must be untouched by rejected requests.
    assert_eq!(store.read().expect("read"), state(&["kept"], &["kept"]));

    // Exact boundary: 256 Unicode scalar values (even with surrounding spaces) and 500 IDs succeed.
    let max_unicode = format!("  {}  ", "中".repeat(MAX_ID_CHARS));
    let ok_ids: Vec<String> = (0..MAX_IDS_PER_SET).map(|i| format!("ok-{i}")).collect();
    let ok_body = serde_json::json!({ "shown": ok_ids, "unread": [max_unicode] }).to_string();
    let ok = handle_http(&mut store, &put_req(Some("application/json"), ok_body)).expect("boundary 200");
    assert_eq!(ok.status, 200);
}

#[test]
fn http_put_body_too_large_returns_413() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("http413.db")).expect("open");

    let flagged = handle_http(
        &mut store,
        &HttpRequest {
            method: "PUT".to_owned(),
            content_type: Some("application/json".to_owned()),
            body: String::new(),
            body_too_large: true,
        },
    )
    .expect("413 flagged");
    assert_eq!(flagged.status, 413);
    assert_eq!(header(&flagged.headers, "cache-control"), Some("no-store"));

    // Defense-in-depth: Rust also enforces MAX_BODY_BYTES directly.
    let huge = format!("{{\"shown\":[\"{}\"],\"unread\":[]}}", "a".repeat(MAX_BODY_BYTES));
    let direct = handle_http(&mut store, &put_req(Some("application/json"), huge)).expect("413 direct");
    assert_eq!(direct.status, 413);
}

#[test]
fn step_http_and_legacy_ops_coexist() {
    let dir = tempdir().expect("temp dir");
    let mut store = Store::open(&dir.path().join("coexist.db")).expect("open");

    let put = step(
        &mut store,
        r#"{"cmd":"http","method":"PUT","contentType":"application/json","body":"{\"shown\":[\" s1 \",\"s1\"],\"unread\":[\"s1\"]}","bodyTooLarge":false}"#,
    );
    assert!(!put.exit);
    let put_json = response(&put.response);
    assert_eq!(put_json["ok"], true);
    assert_eq!(put_json["status"], 200);

    let read = step(&mut store, r#"{"cmd":"read"}"#);
    let read_json = response(&read.response);
    assert_eq!(read_json["ok"], true);
    assert_eq!(read_json["shown"], serde_json::json!(["s1"]));
    assert_eq!(read_json["unread"], serde_json::json!(["s1"]));

    let write = step(&mut store, r#"{"cmd":"write","shown":["s2"],"unread":[]}"#);
    assert_eq!(response(&write.response)["ok"], true);

    let get = step(&mut store, r#"{"cmd":"http","method":"GET"}"#);
    let get_json = response(&get.response);
    assert_eq!(get_json["ok"], true);
    assert_eq!(get_json["status"], 200);
    let body_str = get_json["body"].as_str().expect("body string");
    assert_eq!(response(body_str), serde_json::json!({ "shown": ["s2"], "unread": [] }));
}

#[test]
fn binary_http_op_end_to_end() {
    let dir = tempdir().expect("temp dir");
    let db = dir.path().join("http-ipc.db");
    let mut child = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");

    let mut stdin = child.stdin.take().expect("stdin");
    let reqs = [
        serde_json::json!({ "cmd": "http", "method": "GET" }),
        serde_json::json!({
            "cmd": "http",
            "method": "PUT",
            "contentType": "application/json; charset=utf-8",
            "body": r#"{"shown":["  a  ","a","b"],"unread":["b"," b "]}"#,
            "bodyTooLarge": false
        }),
        serde_json::json!({ "cmd": "http", "method": "GET" }),
        serde_json::json!({ "cmd": "http", "method": "POST" }),
        serde_json::json!({
            "cmd": "http",
            "method": "PUT",
            "contentType": "text/plain",
            "body": r#"{"shown":[],"unread":[]}"#,
            "bodyTooLarge": false
        }),
        serde_json::json!({
            "cmd": "http",
            "method": "PUT",
            "contentType": "application/json",
            "body": r#"{"shown":["bad\nid"],"unread":[]}"#,
            "bodyTooLarge": false
        }),
        serde_json::json!({
            "cmd": "http",
            "method": "PUT",
            "contentType": "application/json",
            "body": "",
            "bodyTooLarge": true
        }),
        serde_json::json!({ "cmd": "read" }),
        serde_json::json!({ "cmd": "close" }),
    ];
    for req in &reqs {
        writeln!(stdin, "{req}").expect("write req");
    }
    drop(stdin);

    let output = child.wait_with_output().expect("wait binary");
    assert_eq!(output.status.code(), Some(0), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    assert!(output.stderr.is_empty(), "unexpected stderr: {}", String::from_utf8_lossy(&output.stderr));
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let lines: Vec<serde_json::Value> = stdout.lines().map(response).collect();
    assert_eq!(lines.len(), reqs.len(), "lines: {lines:?}");

    // 0: initial GET -> 200 empty
    assert_eq!(lines[0]["ok"], true);
    assert_eq!(lines[0]["status"], 200);
    assert_eq!(response(lines[0]["body"].as_str().unwrap()), serde_json::json!({ "shown": [], "unread": [] }));

    // 1: PUT trim+dedup -> 200 ok
    assert_eq!(lines[1]["ok"], true);
    assert_eq!(lines[1]["status"], 200);
    assert_eq!(response(lines[1]["body"].as_str().unwrap()), serde_json::json!({ "ok": true }));

    // 2: GET -> 200 trimmed+deduped
    assert_eq!(lines[2]["ok"], true);
    assert_eq!(lines[2]["status"], 200);
    let after = response(lines[2]["body"].as_str().unwrap());
    let shown: Vec<String> = serde_json::from_value(after["shown"].clone()).unwrap();
    let unread: Vec<String> = serde_json::from_value(after["unread"].clone()).unwrap();
    assert_eq!(sorted(shown), vec!["a".to_owned(), "b".to_owned()]);
    assert_eq!(sorted(unread), vec!["b".to_owned()]);

    // 3: POST -> 405 + Allow: GET, PUT
    assert_eq!(lines[3]["ok"], true);
    assert_eq!(lines[3]["status"], 405);
    assert!(lines[3]["headers"].as_array().unwrap().contains(&serde_json::json!(["allow", "GET, PUT"])));

    // 4: text/plain -> 415
    assert_eq!(lines[4]["ok"], true);
    assert_eq!(lines[4]["status"], 415);

    // 5: bad ID -> 400
    assert_eq!(lines[5]["ok"], true);
    assert_eq!(lines[5]["status"], 400);

    // 6: bodyTooLarge -> 413
    assert_eq!(lines[6]["ok"], true);
    assert_eq!(lines[6]["status"], 413);

    // 7: read op confirms rejected writes did not alter stored rows
    assert_eq!(lines[7]["ok"], true);
    let persisted_shown: Vec<String> = serde_json::from_value(lines[7]["shown"].clone()).unwrap();
    assert_eq!(sorted(persisted_shown), vec!["a".to_owned(), "b".to_owned()]);

    // 8: close
    assert_eq!(lines[8]["ok"], true);
}
