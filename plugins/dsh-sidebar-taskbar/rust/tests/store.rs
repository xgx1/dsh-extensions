//! Store, protocol, trust-boundary, and real binary CLI/IPC behaviour.

use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Barrier};
use std::thread;

use dsh_sidebar_taskbar_core::{
    DoneState, LineRead, MAX_ID_CHARS, MAX_IDS_PER_SET, MAX_LINE_BYTES, Store, read_bounded_line,
    step,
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
