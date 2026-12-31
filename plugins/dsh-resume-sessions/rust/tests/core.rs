//! Unit, SQLite, policy, trust-boundary, and real binary CLI/IPC tests
//! for `dsh-resume-sessions-core`.

use std::io::{self, BufRead, Cursor, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use dsh_resume_sessions_core::{
    DEFAULT_DELAY_MS, DEFAULT_RESUME_PROMPT, EventDecision, InnerReason, LineRead, MAX_DELAY_MS,
    MAX_ID_CHARS, MAX_LINE_BYTES, MAX_PROMPT_CHARS, Store, StoredHeader, TurnEndReason,
    goal_blocks_resume, interrupted_by_shutdown, is_writer_held_error, read_bounded_line,
    resolve_config, resolve_config_with_undefined_keys, step,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::tempdir;

const BIN: &str = env!("CARGO_BIN_EXE_dsh-resume-sessions-core");

fn parse(line: &str) -> Value {
    serde_json::from_str(line).expect("protocol answer is valid JSON")
}

#[test]
fn resolve_config_defaults_and_valid_values() {
    let def = resolve_config(&json!({})).expect("empty object defaults");
    assert!(def.enabled);
    assert_eq!(def.delay_ms, DEFAULT_DELAY_MS);
    assert_eq!(def.prompt, DEFAULT_RESUME_PROMPT);
    assert_eq!(def.db_path, None);

    let custom = resolve_config(&json!({
        "enabled": false,
        "delayMs": 0,
        "prompt": "Continue carefully.",
        "dbPath": "/tmp/custom-resume.db"
    }))
    .expect("valid custom config");
    assert!(!custom.enabled);
    assert_eq!(custom.delay_ms, 0);
    assert_eq!(custom.prompt, "Continue carefully.");
    assert_eq!(custom.db_path.as_deref(), Some("/tmp/custom-resume.db"));

    let max_delay = resolve_config(&json!({ "delayMs": MAX_DELAY_MS })).expect("max delay");
    assert_eq!(max_delay.delay_ms, MAX_DELAY_MS);

    // Known key explicitly set to undefined in JS is tolerated.
    let undef_known = resolve_config_with_undefined_keys(
        &json!({}),
        &["enabled".to_string(), "delayMs".to_string()],
    )
    .expect("known undefined keys allowed");
    assert!(undef_known.enabled);
}

#[test]
fn resolve_config_rejects_invalid_inputs() {
    let bad_cases = vec![
        json!(null),
        json!([]),
        json!("enabled"),
        json!(42),
        json!(true),
        json!({ "extra": 1 }),
        json!({ "enabled": "false" }),
        json!({ "enabled": 0 }),
        json!({ "enabled": null }),
        json!({ "delayMs": -1 }),
        json!({ "delayMs": MAX_DELAY_MS + 1 }),
        json!({ "delayMs": 1.5 }),
        json!({ "delayMs": "2000" }),
        json!({ "delayMs": null }),
        json!({ "prompt": "" }),
        json!({ "prompt": "   " }),
        json!({ "prompt": "bad\0nul" }),
        json!({ "prompt": "x".repeat(MAX_PROMPT_CHARS + 1) }),
        json!({ "prompt": 123 }),
        json!({ "dbPath": "" }),
        json!({ "dbPath": "   " }),
        json!({ "dbPath": "/tmp/bad\npath.db" }),
        json!({ "dbPath": 123 }),
    ];
    for bad in bad_cases {
        assert!(resolve_config(&bad).is_err(), "expected error for {bad}");
    }

    // Unknown key with JS undefined value must still be rejected.
    let err = resolve_config_with_undefined_keys(&json!({}), &["ghost".to_string()])
        .expect_err("unknown undefined key rejected");
    assert!(err.to_string().contains("unknown config key \"ghost\""));
}

#[test]
fn policy_predicates_match_contract() {
    assert!(interrupted_by_shutdown(Some(&TurnEndReason {
        kind: "aborted".to_string(),
        reason: Some(InnerReason {
            kind: Some("disposed".to_string()),
        }),
    })));
    assert!(!interrupted_by_shutdown(Some(&TurnEndReason {
        kind: "aborted".to_string(),
        reason: Some(InnerReason {
            kind: Some("user".to_string()),
        }),
    })));
    assert!(!interrupted_by_shutdown(Some(&TurnEndReason {
        kind: "completed".to_string(),
        reason: None,
    })));
    assert!(!interrupted_by_shutdown(Some(&TurnEndReason {
        kind: "interrupted".to_string(),
        reason: None,
    })));
    assert!(!interrupted_by_shutdown(None));

    assert!(!goal_blocks_resume(None));
    assert!(!goal_blocks_resume(Some("active")));
    assert!(!goal_blocks_resume(Some("complete")));
    assert!(goal_blocks_resume(Some("paused")));
    assert!(goal_blocks_resume(Some("blocked")));

    assert!(is_writer_held_error(Some("session/writer-held"), None, None));
    assert!(is_writer_held_error(None, Some("SessionAlreadyOwnedError"), Some("locked")));
    assert!(is_writer_held_error(None, None, Some("failed: session/writer-held by pid 9")));
    assert!(is_writer_held_error(None, None, Some("SessionAlreadyOwnedError: busy")));
    assert!(!is_writer_held_error(Some("session/not-found"), None, Some("gone")));
    assert!(!is_writer_held_error(None, None, None));
}

#[test]
fn store_preserves_legacy_schema_wal_mode_and_reopen_durability() {
    let dir = tempdir().expect("tempdir");
    let nested = dir.path().join("home").join("resume.db");

    // Seed using the exact legacy Turso DDL before opening through Store.
    std::fs::create_dir_all(nested.parent().unwrap()).expect("mkdir");
    {
        let legacy = Connection::open(&nested).expect("legacy open");
        legacy
            .execute_batch("CREATE TABLE IF NOT EXISTS active (session_id TEXT PRIMARY KEY) STRICT;")
            .expect("legacy ddl");
        legacy
            .execute("INSERT INTO active (session_id) VALUES (?1)", ["legacy-s1"])
            .expect("legacy insert");
    }

    {
        let mut store = Store::open(&nested).expect("open existing db");
        assert_eq!(store.list().expect("list"), vec!["legacy-s1"]);
        store.keep("s2").expect("keep s2");
        store.keep("legacy-s1").expect("idempotent keep");
        store.keep("s3").expect("keep s3");
        assert_eq!(
            store.list().expect("ordered list"),
            vec!["legacy-s1", "s2", "s3"]
        );
        store.drop_one("s2").expect("drop s2");
        assert_eq!(store.list().expect("after drop"), vec!["legacy-s1", "s3"]);
        store.drop_many(&["s3".to_string(), "missing".to_string()]).expect("drop_many");
        assert_eq!(store.list().expect("after drop_many"), vec!["legacy-s1"]);
        store.checkpoint_truncate().expect("checkpoint");
    }

    // Verify PRAGMA settings and reopen durability.
    let verify_conn = Connection::open(&nested).expect("verify open");
    let mode: String = verify_conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .expect("journal_mode");
    assert_eq!(mode.to_ascii_lowercase(), "wal");

    let reopened = Store::open(Path::new(&nested)).expect("reopen");
    assert_eq!(reopened.list().expect("reopened list"), vec!["legacy-s1"]);
}

#[cfg(unix)]
#[test]
fn store_creates_parent_dir_with_0700_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().expect("tempdir");
    let parent = dir.path().join("private-home");
    let db = parent.join("resume.db");
    let _store = Store::open(&db).expect("open");
    let mode = std::fs::metadata(&parent).expect("stat").permissions().mode() & 0o777;
    assert_eq!(mode, 0o700, "expected 0700 parent dir, got {mode:o}");
}

#[test]
fn store_busy_timeout_waits_for_concurrent_writer() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("busy.db");
    let mut init = Store::open(&db).expect("init");
    init.keep("seed").expect("seed");
    drop(init);

    let barrier = Arc::new(Barrier::new(2));
    let b1 = Arc::clone(&barrier);
    let p1 = db.clone();
    let holder = thread::spawn(move || {
        let conn = Connection::open(&p1).expect("holder open");
        conn.execute_batch("BEGIN IMMEDIATE;").expect("lock");
        b1.wait();
        thread::sleep(Duration::from_millis(120));
        conn.execute(
            "INSERT INTO active (session_id) VALUES (?1)",
            ["from-holder"],
        )
        .expect("holder insert");
        conn.execute_batch("COMMIT;").expect("commit");
    });

    barrier.wait();
    let mut store = Store::open(&db).expect("second open");
    store.keep("from-store").expect("waits via busy_timeout");
    holder.join().expect("holder thread");

    let mut listed = store.list().expect("list");
    listed.sort();
    assert_eq!(listed, vec!["from-holder", "from-store", "seed"]);
}

#[test]
fn record_session_event_and_select_resumes_and_drop_all() {
    let dir = tempdir().expect("tempdir");
    let mut store = Store::open(&dir.path().join("events.db")).expect("open");

    // Subagent and side sessions are tracked.
    assert_eq!(
        store
            .record_session_event("sub-1", Some("subagent"), "turn/start", None, Some(100))
            .expect("subagent"),
        EventDecision::Kept
    );
    assert_eq!(
        store
            .record_session_event("side-1", Some("side"), "turn/start", None, Some(101))
            .expect("side"),
        EventDecision::Kept
    );

    store.drop_all().expect("reset");

    // Root session completes -> dropped.
    assert_eq!(
        store
            .record_session_event("root-done", None, "turn/start", None, Some(102))
            .expect("start"),
        EventDecision::Kept
    );
    assert_eq!(
        store
            .record_session_event(
                "root-done",
                None,
                "turn/end",
                Some(&json!({ "kind": "completed" })),
                Some(103),
            )
            .expect("completed"),
        EventDecision::Dropped
    );

    // Root session aborted by user -> dropped.
    store
        .record_session_event("root-user-cancel", None, "turn/start", None, Some(104))
        .expect("start");
    assert_eq!(
        store
            .record_session_event(
                "root-user-cancel",
                None,
                "turn/end",
                Some(&json!({ "kind": "aborted", "reason": { "kind": "user" } })),
                Some(105),
            )
            .expect("user abort"),
        EventDecision::Dropped
    );

    // Root session interrupted by shutdown -> kept.
    store
        .record_session_event("root-stop", None, "turn/start", None, Some(106))
        .expect("start");
    assert_eq!(
        store
            .record_session_event(
                "root-stop",
                None,
                "turn/end",
                Some(&json!({ "kind": "aborted", "reason": { "kind": "disposed" } })),
                Some(107),
            )
            .expect("shutdown abort"),
        EventDecision::Kept
    );

    // Unrelated event type -> ignored.
    assert_eq!(
        store
            .record_session_event("root-stop", None, "text/delta", None, Some(108))
            .expect("delta"),
        EventDecision::Ignored
    );

    // Seed additional rows for select_resumes.
    store.keep("root-live").expect("live");
    store.keep("root-archived").expect("archived");
    store.keep("stray-side").expect("stray side");
    store.keep("vanished").expect("vanished");

    let headers = vec![
        StoredHeader { id: "root-stop".into(), origin: None },
        StoredHeader { id: "root-live".into(), origin: None },
        StoredHeader { id: "root-archived".into(), origin: None },
        StoredHeader { id: "stray-side".into(), origin: Some("unsupported".into()) },
    ];
    let sel = store
        .select_resumes(
            Some(&headers),
            &["root-archived".to_string()],
            &["root-live".to_string()],
        )
        .expect("select_resumes with headers");
    assert_eq!(sel.resume, vec!["root-stop"]);
    assert_eq!(sel.live, vec!["root-live"]);
    assert_eq!(sel.drop, vec!["root-archived", "stray-side", "vanished"]);

    // Without headers: only archived -> drop, live -> live, rest -> resume in order.
    let sel_no_hdr = store
        .select_resumes(None, &["root-archived".to_string()], &["root-live".to_string()])
        .expect("select_resumes without headers");
    assert_eq!(sel_no_hdr.resume, vec!["root-stop", "stray-side", "vanished"]);
    assert_eq!(sel_no_hdr.live, vec!["root-live"]);
    assert_eq!(sel_no_hdr.drop, vec!["root-archived"]);

    store.drop_all().expect("drop_all");
    assert!(store.list().expect("empty after drop_all").is_empty());
}

#[test]
fn validates_session_id_trust_boundaries() {
    let dir = tempdir().expect("tempdir");
    let mut store = Store::open(&dir.path().join("bounds.db")).expect("open");

    assert!(store.keep("").is_err());
    assert!(store.keep("   ").is_err());
    assert!(store.keep("bad\nid").is_err());
    assert!(store.keep("bad\0id").is_err());
    assert!(store.keep(&"x".repeat(MAX_ID_CHARS + 1)).is_err());
    assert!(store.keep(&"x".repeat(MAX_ID_CHARS)).is_ok());
}

#[test]
fn bounded_line_reader_handles_caps_utf8_crlf_and_io_errors() {
    let mut cur = Cursor::new(b"ab\r\n123456789\nok\n".to_vec());
    assert_eq!(read_bounded_line(&mut cur, 4).unwrap(), LineRead::Line("ab".into()));
    assert_eq!(read_bounded_line(&mut cur, 4).unwrap(), LineRead::TooLong);
    assert_eq!(read_bounded_line(&mut cur, 4).unwrap(), LineRead::Line("ok".into()));
    assert_eq!(read_bounded_line(&mut cur, 4).unwrap(), LineRead::Eof);

    let mut bad_utf8 = Cursor::new(vec![0xff, 0xfe, b'\n']);
    assert_eq!(read_bounded_line(&mut bad_utf8, 64).unwrap(), LineRead::InvalidUtf8);

    struct FailingReader;
    impl Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("simulated read failure"))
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
fn step_recovers_from_malformed_json_and_unknown_cmd() {
    let dir = tempdir().expect("tempdir");
    let mut store = Store::open(&dir.path().join("step.db")).expect("open");
    store.keep("a").expect("keep");

    let bad = step(&mut store, "not json");
    assert!(!bad.exit);
    assert_eq!(parse(&bad.response)["ok"], false);

    let unknown = step(&mut store, r#"{"cmd":"bogus"}"#);
    assert!(!unknown.exit);
    assert_eq!(parse(&unknown.response)["ok"], false);

    let listed = step(&mut store, r#"{"cmd":"list"}"#);
    assert!(!listed.exit);
    let ans = parse(&listed.response);
    assert_eq!(ans["ok"], true);
    assert_eq!(ans["sessions"], json!(["a"]));

    let closed = step(&mut store, r#"{"cmd":"close"}"#);
    assert!(closed.exit);
    assert_eq!(parse(&closed.response)["ok"], true);
}

#[test]
fn binary_missing_or_extra_args_exit_2_on_stderr_only() {
    let out = Command::new(BIN).output().expect("spawn");
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("usage:"));

    let out2 = Command::new(BIN).args(["a", "b"]).output().expect("spawn");
    assert_eq!(out2.status.code(), Some(2));
    assert!(out2.stdout.is_empty());
}

#[test]
fn binary_open_failure_writes_stderr_only_and_exits_2() {
    let dir = tempdir().expect("tempdir");
    let out = Command::new(BIN).arg(dir.path()).output().expect("spawn");
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(!out.stderr.is_empty());
}

#[test]
fn binary_clean_eof_exits_0_and_checkpoints_wal() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("eof.db");
    let mut child = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    {
        let mut stdin = child.stdin.take().expect("stdin");
        writeln!(stdin, r#"{{"cmd":"keep","sessionId":"eof-s1"}}"#).expect("write");
    }
    let out = child.wait_with_output().expect("wait");
    assert_eq!(out.status.code(), Some(0));
    let stdout = String::from_utf8(out.stdout).expect("utf8");
    let lines: Vec<Value> = stdout.lines().map(parse).collect();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["ok"], true);
    // WAL should be truncated to 0 bytes (or removed) on clean EOF.
    let wal = dir.path().join("eof.db-wal");
    if let Ok(meta) = std::fs::metadata(&wal) {
        assert_eq!(meta.len(), 0, "expected WAL to be truncated on EOF");
    }
    let reopened = Store::open(&db).expect("reopen");
    assert_eq!(reopened.list().expect("list"), vec!["eof-s1"]);
}

#[test]
fn binary_full_protocol_roundtrip_oversize_recovery_and_close() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("ipc.db");
    let mut child = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");

    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, r#"{{"cmd":"resolve_config","config":{{"enabled":true,"delayMs":1500}}}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"record_session_event","sessionId":"s1","eventType":"turn/start"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"record_session_event","sessionId":"sub","origin":"subagent","eventType":"turn/start"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"keep","sessionId":"s2"}}"#).unwrap();
    writeln!(stdin, "not valid json").unwrap();
    let huge = "x".repeat(MAX_LINE_BYTES + 128);
    writeln!(stdin, "{huge}").unwrap();
    writeln!(stdin, r#"{{"cmd":"select_resumes","archivedIds":[],"liveIds":["s2"]}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"goal_blocks_resume","phase":"paused"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"goal_blocks_resume","phase":"complete"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"is_writer_held_error","code":"session/writer-held"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"interrupted_by_shutdown","reason":{{"kind":"aborted","reason":{{"kind":"disposed"}}}}}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"drop","sessionId":"s2"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"list"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"drop_all"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"list"}}"#).unwrap();
    writeln!(stdin, r#"{{"cmd":"close"}}"#).unwrap();
    drop(stdin);

    let out = child.wait_with_output().expect("wait");
    assert_eq!(out.status.code(), Some(0), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8(out.stdout).expect("utf8");
    let lines: Vec<Value> = stdout.lines().map(parse).collect();
    assert_eq!(lines.len(), 16, "lines: {lines:?}");
    assert_eq!(lines[0]["ok"], true);
    assert_eq!(lines[0]["config"]["delayMs"], 1500);
    assert_eq!(lines[1]["action"], "kept");
    assert_eq!(lines[2]["action"], "kept");
    assert_eq!(lines[3]["ok"], true);
    assert_eq!(lines[4]["ok"], false);
    assert_eq!(lines[5]["ok"], false);
    assert_eq!(lines[6]["resume"], json!(["s1", "sub"]));
    assert_eq!(lines[6]["live"], json!(["s2"]));
    assert_eq!(lines[7]["blocks"], true);
    assert_eq!(lines[8]["blocks"], false);
    assert_eq!(lines[9]["writerHeld"], true);
    assert_eq!(lines[10]["interrupted"], true);
    assert_eq!(lines[11]["ok"], true);
    assert_eq!(lines[12]["sessions"], json!(["s1", "sub"]));
    assert_eq!(lines[13]["ok"], true);
    assert_eq!(lines[14]["sessions"], json!([]));
    assert_eq!(lines[15]["ok"], true);
}

#[test]
fn binary_resolve_config_oneshot_mode() {
    let mut child = Command::new(BIN)
        .arg("--resolve-config")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    {
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, r#"{{"config":{{"enabled":false,"delayMs":500,"prompt":"Go on"}}}}"#).unwrap();
    }
    let out = child.wait_with_output().expect("wait");
    assert_eq!(out.status.code(), Some(0));
    assert!(out.stderr.is_empty());
    let ans = parse(&String::from_utf8(out.stdout).unwrap());
    assert_eq!(ans["ok"], true);
    assert_eq!(ans["config"]["enabled"], false);
    assert_eq!(ans["config"]["delayMs"], 500);
    assert_eq!(ans["config"]["prompt"], "Go on");

    let mut bad = Command::new(BIN)
        .arg("--resolve-config")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    {
        let mut stdin = bad.stdin.take().unwrap();
        writeln!(stdin, r#"{{"config":{{"bogus":1}}}}"#).unwrap();
    }
    let out_bad = bad.wait_with_output().expect("wait");
    assert_eq!(out_bad.status.code(), Some(0));
    let ans_bad = parse(&String::from_utf8(out_bad.stdout).unwrap());
    assert_eq!(ans_bad["ok"], false);
    assert!(ans_bad["error"].as_str().unwrap().contains("unknown config key"));
}

#[test]
fn live_agent_needs_resume_and_partition_status() {
    use dsh_resume_sessions_core::{LiveAgent, live_agent_needs_resume, partition_resumes_with_agents};

    assert!(live_agent_needs_resume(Some("idle")));
    assert!(!live_agent_needs_resume(Some("running")));
    assert!(live_agent_needs_resume(None));

    let tracked: Vec<String> = ["s-run", "s-idle", "s-unknown", "s-cold"]
        .into_iter()
        .map(String::from)
        .collect();
    let live_agents = vec![
        LiveAgent { id: "s-run".into(), status: Some("running".into()) },
        LiveAgent { id: "s-idle".into(), status: Some("idle".into()) },
        LiveAgent { id: "s-unknown".into(), status: None },
    ];
    let sel = partition_resumes_with_agents(&tracked, None, &[], &[], &live_agents);
    assert_eq!(sel.live, vec!["s-run"]);
    assert_eq!(sel.resume, vec!["s-idle", "s-unknown", "s-cold"]);
    assert!(sel.drop.is_empty());

    let dir = tempdir().expect("tempdir");
    let mut store = Store::open(&dir.path().join("live-status.db")).expect("open");
    store.keep("s-run").unwrap();
    store.keep("s-idle").unwrap();
    let step_run = dsh_resume_sessions_core::step(&mut store, r#"{"cmd":"live_agent_needs_resume","status":"running"}"#);
    assert_eq!(parse(&step_run.response)["needsResume"], false);
    let step_idle = dsh_resume_sessions_core::step(&mut store, r#"{"cmd":"live_agent_needs_resume","status":"idle"}"#);
    assert_eq!(parse(&step_idle.response)["needsResume"], true);
    let step_none = dsh_resume_sessions_core::step(&mut store, r#"{"cmd":"live_agent_needs_resume"}"#);
    assert_eq!(parse(&step_none.response)["needsResume"], true);
    let step_sel = dsh_resume_sessions_core::step(
        &mut store,
        r#"{"cmd":"select_resumes","archivedIds":[],"liveAgents":[{"id":"s-run","status":"running"},{"id":"s-idle","status":"idle"}]}"#,
    );
    let sel_json = parse(&step_sel.response);
    assert_eq!(sel_json["live"], json!(["s-run"]));
    assert_eq!(sel_json["resume"], json!(["s-idle"]));
}

#[cfg(unix)]
#[test]
fn binary_exits_1_on_genuine_stdin_io_error() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("ioerr.db");
    let dir_fd = std::fs::File::open(dir.path()).expect("open dir");
    let out = Command::new(BIN)
        .arg(&db)
        .stdin(Stdio::from(dir_fd))
        .output()
        .expect("spawn");
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert!(!out.stderr.is_empty());
}
