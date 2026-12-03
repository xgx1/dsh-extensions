//! Store and protocol behaviour, exercised through the library (no subprocess).

use std::path::Path;

use dsh_sidebar_taskbar_core::{DoneState, Store, step};
use tempfile::tempdir;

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
