use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use dsh_llm_retry_schedule_core::MAX_LINE_BYTES;
use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_dsh-llm-retry-schedule-core");

#[test]
fn cli_end_to_end_protocol_and_clean_close() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn core binary");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    let mut send = |req: &str| -> Value {
        writeln!(stdin, "{req}").expect("write request");
        stdin.flush().expect("flush stdin");
        let mut line = String::new();
        let read = stdout.read_line(&mut line).expect("read reply");
        assert!(read > 0, "unexpected EOF waiting for reply");
        serde_json::from_str(&line).expect("valid JSON reply")
    };

    // 1. Defaults
    let defaults = send(&json!({ "cmd": "defaults" }).to_string());
    assert_eq!(defaults["ok"], true);
    assert_eq!(defaults["maxRetries"], 1000);
    assert!(defaults["retryableCodes"].as_array().expect("codes").iter().any(|v| v == "INVALID_TOOL_ARGUMENTS"));

    // 2. Configure omitted (all defaults)
    let cfg_default = send(&json!({ "cmd": "configure" }).to_string());
    assert_eq!(cfg_default["ok"], true);
    assert_eq!(cfg_default["schedule"]["policyKey"], "[1000,[[1,5000],[5,10000],[20,60000]],null,0]");

    // 3. Configure explicit null is rejected without breaking the loop
    let cfg_null = send(&json!({ "cmd": "configure", "config": null }).to_string());
    assert_eq!(cfg_null["ok"], false);
    assert!(cfg_null["error"].as_str().expect("error").contains("must be an object"));

    // 4. Configure custom budget & jitter
    let cfg_custom = send(
        &json!({
            "cmd": "configure",
            "config": { "maxRetries": 2, "jitterRatio": 0.5 }
        })
        .to_string(),
    );
    assert_eq!(cfg_custom["ok"], true);
    assert_eq!(cfg_custom["schedule"]["maxRetries"], 2);

    // 5. Compute delay via IPC
    let d_low = send(&json!({ "cmd": "compute_delay", "retry": 1, "randomUnit": -5 }).to_string());
    assert_eq!(d_low["ok"], true);
    assert_eq!(d_low["delayMs"], 2500);
    let d_null = send(&json!({ "cmd": "compute_delay", "retry": 20, "randomUnit": null }).to_string());
    assert_eq!(d_null["delayMs"], 60000);

    // 6. Decide retry with __proto__ provider, exhaust budget, then clear_session
    let r1 = send(
        &json!({
            "cmd": "decide_retry",
            "sessionId": "__proto__",
            "provider": "__proto__",
            "turn": 1,
            "step": 2,
            "failure": { "code": "INVALID_TOOL_ARGUMENTS", "message": "bad args" },
            "randomUnit": 0.5
        })
        .to_string(),
    );
    assert_eq!(r1["ok"], true);
    assert_eq!(r1["action"], "retry");
    assert_eq!(r1["retry"], 1);
    assert_eq!(r1["delayMs"], 5000);
    assert_eq!(r1["retryEventData"]["mode"], "normal");
    assert_eq!(r1["retryEventData"]["turn"], 1);
    assert_eq!(r1["retryEventData"]["step"], 2);
    assert_eq!(r1["retryStartedEventData"]["retryId"], r1["retryEventData"]["retryId"]);

    let r2 = send(
        &json!({
            "cmd": "decide_retry",
            "sessionId": "__proto__",
            "provider": "__proto__",
            "turn": 1,
            "step": 2,
            "failure": { "code": "SERVER", "message": "500" },
            "randomUnit": 0.5
        })
        .to_string(),
    );
    assert_eq!(r2["action"], "retry");
    assert_eq!(r2["retry"], 2);
    assert_eq!(r2["retryId"], r1["retryId"]);

    let r3 = send(
        &json!({
            "cmd": "decide_retry",
            "sessionId": "__proto__",
            "provider": "__proto__",
            "turn": 1,
            "step": 2,
            "failure": { "code": "SERVER", "message": "500" },
            "randomUnit": 0.5
        })
        .to_string(),
    );
    assert_eq!(r3["action"], "give_up");
    assert_eq!(r3["reason"], "budget_exhausted");

    let cleared = send(&json!({ "cmd": "clear_session", "sessionId": "__proto__" }).to_string());
    assert_eq!(cleared["ok"], true);

    let r_after = send(
        &json!({
            "cmd": "decide_retry",
            "sessionId": "__proto__",
            "provider": "__proto__",
            "turn": 1,
            "step": 3,
            "failure": { "code": "SERVER", "message": "500" },
            "randomUnit": 0.5
        })
        .to_string(),
    );
    assert_eq!(r_after["action"], "retry");
    assert_eq!(r_after["retry"], 1);
    assert_ne!(r_after["retryId"], r1["retryId"]);

    // 7. Close exits 0 with empty stderr
    let closed = send(&json!({ "cmd": "close" }).to_string());
    assert_eq!(closed["ok"], true);
    drop(stdin);

    let output = child.wait_with_output().expect("wait child");
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
}

#[test]
fn cli_enforces_1mib_cap_invalid_utf8_and_clean_eof() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn core binary");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    // Oversized line (> 1 MiB) is rejected and drained cleanly
    let mut oversized = vec![b'a'; MAX_LINE_BYTES + 64];
    oversized.push(b'\n');
    stdin.write_all(&oversized).expect("write oversized");
    stdin.flush().expect("flush oversized");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read oversized reply");
    let rep: Value = serde_json::from_str(&line).expect("json");
    assert_eq!(rep["ok"], false);
    assert!(rep["error"].as_str().expect("err").contains("exceeds"));

    // Invalid UTF-8 line is rejected cleanly
    stdin.write_all(&[0xff, 0xfe, b'\n']).expect("write invalid utf8");
    stdin.flush().expect("flush invalid utf8");
    line.clear();
    stdout.read_line(&mut line).expect("read invalid utf8 reply");
    let rep2: Value = serde_json::from_str(&line).expect("json");
    assert_eq!(rep2["ok"], false);
    assert!(rep2["error"].as_str().expect("err").contains("utf-8"));

    // Next valid request still works
    writeln!(stdin, "{{\"cmd\":\"clear_all\"}}").expect("write clear_all");
    stdin.flush().expect("flush clear_all");
    line.clear();
    stdout.read_line(&mut line).expect("read clear_all reply");
    let rep3: Value = serde_json::from_str(&line).expect("json");
    assert_eq!(rep3["ok"], true);

    // Clean EOF exits 0 with empty stderr
    drop(stdin);
    let output = child.wait_with_output().expect("wait child");
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
}
#[test]
fn cli_recovers_from_malformed_json_and_unknown_command() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn core binary");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    let mut send_raw = |raw: &str| -> Value {
        writeln!(stdin, "{raw}").expect("write");
        stdin.flush().expect("flush");
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read");
        serde_json::from_str(&line).expect("json")
    };

    let bad_json = send_raw("{not valid json");
    assert_eq!(bad_json["ok"], false);

    let unknown_cmd = send_raw("{\"cmd\":\"unknown_op\"}");
    assert_eq!(unknown_cmd["ok"], false);

    // Engine remains healthy after errors.
    let ok = send_raw("{\"cmd\":\"defaults\"}");
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["maxRetries"], 1000);

    drop(stdin);
    let output = child.wait_with_output().expect("wait");
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
}

