//! End-to-end stdio integration tests spawning the compiled `dsh-task-manager-core` binary.

use dsh_task_manager_core::store::Store;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

struct Harness {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: AtomicU64,
    next_sid: AtomicU64,
    host_calls: Vec<(String, Value)>,
    workspaces: Vec<Value>,
}

impl Harness {
    async fn spawn(state_dir: &std::path::Path, workspaces: Vec<Value>) -> Self {
        let bin = env!("CARGO_BIN_EXE_dsh-task-manager-core");
        let mut child = Command::new(bin)
            .env("DSH_TASK_MANAGER_STATE_DIR", state_dir)
            // Never spawn real desktop popups / notify-send from E2E fixtures.
            .env("DSH_TASK_MANAGER_NOTIFY", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn dsh-task-manager-core");
        let stdin = child.stdin.take().expect("child stdin");
        let stdout = BufReader::new(child.stdout.take().expect("child stdout"));
        Self {
            child,
            stdin: Some(stdin),
            stdout,
            next_id: AtomicU64::new(1),
            next_sid: AtomicU64::new(1),
            host_calls: Vec::new(),
            workspaces,
        }
    }

    async fn send(&mut self, frame: &Value) {
        let mut line = serde_json::to_string(frame).unwrap();
        line.push('\n');
        let stdin = self.stdin.as_mut().expect("stdin still open");
        stdin.write_all(line.as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();
    }

    /// Issue a Node -> Rust `req`, transparently answering any nested `host_req` callbacks.
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.send(&json!({
            "type": "req",
            "id": req_id,
            "method": method,
            "params": params,
        }))
        .await;

        loop {
            let mut line = String::new();
            let n = self.stdout.read_line(&mut line).await.unwrap();
            assert!(n > 0, "unexpected EOF waiting for response to {method}");
            let frame: Value = serde_json::from_str(line.trim()).unwrap();
            match frame["type"].as_str() {
                Some("host_req") => {
                    let hid = frame["id"].as_u64().unwrap();
                    let hmethod = frame["method"].as_str().unwrap().to_string();
                    let hparams = frame["params"].clone();
                    self.host_calls.push((hmethod.clone(), hparams));
                    let result = self.handle_host_req(&hmethod);
                    self.send(&json!({
                        "type": "host_res",
                        "id": hid,
                        "result": result,
                    }))
                    .await;
                }
                Some("res") => {
                    assert_eq!(frame["id"].as_u64(), Some(req_id));
                    if !frame["error"].is_null() {
                        return Err(frame["error"].clone());
                    }
                    return Ok(frame["result"].clone());
                }
                other => panic!("unexpected frame type {other:?}: {frame}"),
            }
        }
    }

    fn handle_host_req(&mut self, method: &str) -> Value {
        match method {
            "createSession" => {
                let n = self.next_sid.fetch_add(1, Ordering::Relaxed);
                json!({ "sessionId": format!("e2e-sid-{n}") })
            }
            "deliverMessage" => json!({ "transport": "live" }),
            "probeSession" => {
                json!({ "live": true, "status": "running", "lastActivityMs": 999_999_999_999i64 })
            }
            "listWorkspaces" => json!({ "workspaces": self.workspaces }),
            "ensureWorkspaceSeat" => json!({}),
            "listStoredSessions" => json!({ "sessions": [] }),
            "listArchivedSessions" => json!({ "ids": [] }),
            "getGoalPhase" => json!({ "phase": null }),
            "readTimelineProgress" => json!({ "summaries": {} }),
            "selectModel" => json!({ "ok": true }),
            "listModelCatalog" => json!({ "models": [] }),
            other => panic!("unexpected host_req method: {other}"),
        }
    }

    async fn close_eof(mut self) -> std::process::ExitStatus {
        drop(self.stdin.take());
        self.child.wait().await.expect("wait for core exit")
    }
}

#[tokio::test]
async fn e2e_ping_tools_http_bidirectional_resume_and_clean_eof() {
    let tmp = TempDir::new().unwrap();
    let state_dir = tmp.path().join("state");
    let proj_dir = tmp.path().join("my-project");
    tokio::fs::create_dir_all(&proj_dir).await.unwrap();
    let proj_str = proj_dir.to_string_lossy().to_string();

    let mut h = Harness::spawn(
        &state_dir,
        vec![json!({ "path": proj_str, "title": "MyProject" })],
    )
    .await;

    // 1. engine.ping
    let ping = h.call("engine.ping", json!({})).await.unwrap();
    assert_eq!(ping["ok"], true);
    assert_eq!(ping["version"], "0.8.0");

    // 2. tool.specs(role) + hard role enforcement
    assert_eq!(
        h.call("tool.specs", json!({ "role": "global" }))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        h.call("tool.specs", json!({ "role": "project" }))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        7
    );
    assert_eq!(
        h.call("tool.specs", json!({ "role": "exec" }))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(
        h.call("tool.specs", json!({}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        8
    );

    let forbidden = h
        .call(
            "tool.call",
            json!({ "name": "task_dispatch", "args": { "project": proj_str, "text": "x" }, "role": "exec" }),
        )
        .await
        .unwrap_err();
    assert_eq!(forbidden["code"], "FORBIDDEN");
    assert_eq!(forbidden["status"], 403);

    // 3. http.routes
    let routes = h.call("http.routes", json!({})).await.unwrap();
    assert_eq!(routes["routes"].as_array().unwrap().len(), 33);

    // 4. http.handle validation: 405, 415, 413, 400, 200
    let r405 = h
        .call(
            "http.handle",
            json!({ "method": "POST", "path": "/plugins/dsh-task-manager/state", "query": "", "body": "{}" }),
        )
        .await
        .unwrap();
    assert_eq!(r405["status"], 405);
    assert_eq!(r405["headers"]["allow"], "GET");
    assert_eq!(r405["headers"]["cache-control"], "no-store");

    let r415 = h
        .call(
            "http.handle",
            json!({ "method": "POST", "path": "/plugins/dsh-task-manager/dispatch", "query": "", "body": "{\"text\":\"hi\"}", "contentType": "text/plain" }),
        )
        .await
        .unwrap();
    assert_eq!(r415["status"], 415);

    let r413 = h
        .call(
            "http.handle",
            json!({ "method": "POST", "path": "/plugins/dsh-task-manager/dispatch", "query": "", "body": "{}", "bodyTooLarge": true }),
        )
        .await
        .unwrap();
    assert_eq!(r413["status"], 413);

    let r400 = h
        .call(
            "http.handle",
            json!({ "method": "POST", "path": "/plugins/dsh-task-manager/tasks", "query": "", "body": "not-json" }),
        )
        .await
        .unwrap();
    assert_eq!(r400["status"], 400);

    let r_ctx = h
        .call(
            "http.handle",
            json!({ "method": "GET", "path": "/plugins/dsh-task-manager/context", "query": "", "body": "" }),
        )
        .await
        .unwrap();
    assert_eq!(r_ctx["status"], 200);
    let ctx_body: Value = serde_json::from_str(r_ctx["body"].as_str().unwrap()).unwrap();
    assert_eq!(ctx_body["workspaces"][0]["title"], "MyProject");

    // 5. Bidirectional host_req roundtrip: dispatch -> task_dispatch -> create -> start -> question -> answer -> report
    let r_disp = h
        .call(
            "http.handle",
            json!({ "method": "POST", "path": "/plugins/dsh-task-manager/dispatch", "query": "", "body": "{\"text\":\"完成 E2E 验收\"}" }),
        )
        .await
        .unwrap();
    assert_eq!(r_disp["status"], 200);
    let disp_body: Value = serde_json::from_str(r_disp["body"].as_str().unwrap()).unwrap();
    let global_sid = disp_body["managerSessionId"].as_str().unwrap().to_string();

    let td = h
        .call(
            "tool.call",
            json!({
                "name": "task_dispatch",
                "role": "global",
                "callerSessionId": global_sid,
                "args": { "project": proj_str, "text": "完成 E2E 验收", "title": "E2E 验收" }
            }),
        )
        .await
        .unwrap();
    let tid = td["data"]["taskId"].as_str().unwrap().to_string();

    // Direct create via HTTP returns 201
    let r_create = h
        .call(
            "http.handle",
            json!({
                "method": "POST",
                "path": "/plugins/dsh-task-manager/tasks",
                "query": "",
                "body": json!({ "content": "直接建卡测试", "project": proj_str }).to_string()
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_create["status"], 201);

    // Start dispatched task via HTTP
    let r_start = h
        .call(
            "http.handle",
            json!({
                "method": "POST",
                "path": "/plugins/dsh-task-manager/start",
                "query": "",
                "body": json!({ "taskId": tid }).to_string()
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_start["status"], 200);
    let start_body: Value = serde_json::from_str(r_start["body"].as_str().unwrap()).unwrap();
    let exec_sid = start_body["sessionId"].as_str().unwrap().to_string();

    // Ask question via tool.call, then answer via HTTP
    let q_res = h
        .call(
            "tool.call",
            json!({
                "name": "task_question",
                "role": "exec",
                "callerSessionId": exec_sid,
                "args": { "taskId": tid, "blocking": true, "text": "是否开启严格校验？" }
            }),
        )
        .await
        .unwrap();
    let qid = q_res["data"]["questionId"].as_str().unwrap().to_string();
    let query = json!({ "taskId": tid, "questionId": qid });
    assert!(h.call("task.question_answer", query.clone()).await.unwrap().is_null());

    let r_ans = h
        .call(
            "http.handle",
            json!({
                "method": "POST",
                "path": "/plugins/dsh-task-manager/answer",
                "query": "",
                "body": json!({ "taskId": tid, "questionId": qid, "text": "开启" }).to_string()
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_ans["status"], 200);
    let ans_body: Value = serde_json::from_str(r_ans["body"].as_str().unwrap()).unwrap();
    assert_eq!(ans_body["delivered"], "live");
    assert_eq!(ans_body["task"]["status"], "running");
    assert_eq!(h.call("task.question_answer", query).await.unwrap()["text"], "开启");

    // Dev reports done -> directly Done + WaitingAiAcceptance (no per-card test or stage gate)
    let rep = h
        .call(
            "tool.call",
            json!({
                "name": "task_report",
                "role": "exec",
                "callerSessionId": exec_sid,
                "args": { "taskId": tid, "status": "done", "text": "开发完成", "evidence": ["git diff"] }
            }),
        )
        .await
        .unwrap();
    assert_eq!(rep["data"]["status"], "done");
    assert_eq!(rep["data"]["phase"], "done");
    assert_eq!(rep["data"]["task"]["workflowStage"], "waiting_ai_acceptance");
    assert_eq!(rep["data"]["notifiedProjectManager"], true);

    // Batch acceptance session submits pass verdict via task_acceptance_submit(taskId)
    let acc = h
        .call(
            "tool.call",
            json!({
                "name": "task_acceptance_submit",
                "role": "exec",
                "callerSessionId": exec_sid,
                "args": {
                    "taskId": tid,
                    "verdict": "pass",
                    "summary": "定时批量验收通过",
                    "manualGuide": {
                        "launch": ["xdg-open http://127.0.0.1:5199"],
                        "deviceNotes": "",
                        "features": [{
                            "name": "设置页保存",
                            "howToTest": "点开设置页，改一项后点保存",
                            "expected": "右上角提示「保存成功」"
                        }],
                        "readingList": [{
                            "title": "改动说明",
                            "location": "docs/guide.md",
                            "focus": "核对保存按钮绑定"
                        }],
                        "passCriteria": ["点保存后右上角出现「保存成功」提示"],
                        "changedFiles": "src/settings.tsx",
                        "notDone": "无"
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(acc["data"]["verdict"], "pass");
    assert_eq!(acc["data"]["workflowStage"], "waiting_human_acceptance");

    // 6. resume.event + resume.sweep_select + helpers
    let ev1 = h
        .call(
            "resume.event",
            json!({ "sessionId": "rs-1", "eventType": "turn/start" }),
        )
        .await
        .unwrap();
    assert_eq!(ev1["decision"], "kept");
    let ev2 = h
        .call(
            "resume.event",
            json!({ "sessionId": "rs-2", "eventType": "turn/start" }),
        )
        .await
        .unwrap();
    assert_eq!(ev2["decision"], "kept");
    let ev3 = h
        .call(
            "resume.event",
            json!({ "sessionId": "rs-sub", "origin": "subagent", "eventType": "turn/start" }),
        )
        .await
        .unwrap();
    assert_eq!(ev3["decision"], "kept");
    let ev4 = h
        .call(
            "resume.event",
            json!({ "sessionId": "rs-1", "eventType": "turn/end", "reason": { "kind": "aborted", "reason": { "kind": "disposed" } } }),
        )
        .await
        .unwrap();
    assert_eq!(ev4["decision"], "kept");

    let sweep = h
        .call(
            "resume.sweep_select",
            json!({
                "headers": [{ "id": "rs-1" }, { "id": "rs-2" }],
                "archivedIds": [],
                "liveAgents": [{ "id": "rs-1", "status": "idle" }, { "id": "rs-2", "status": "running" }]
            }),
        )
        .await
        .unwrap();
    assert_eq!(sweep["resume"], json!(["rs-1"]));
    assert_eq!(sweep["live"], json!(["rs-2"]));
    assert_eq!(sweep["drop"], json!(["rs-sub"]));

    assert_eq!(
        h.call(
            "resume.classify_error",
            json!({ "code": "session/writer-held" })
        )
        .await
        .unwrap()["writerHeld"],
        true
    );
    assert_eq!(
        h.call("resume.check_goal", json!({ "phase": "paused" }))
            .await
            .unwrap()["blocks"],
        true
    );
    assert_eq!(
        h.call("resume.check_live", json!({ "status": "idle" }))
            .await
            .unwrap()["needsResume"],
        true
    );
    assert_eq!(
        h.call("resume.drop", json!({ "sessionId": "rs-2" }))
            .await
            .unwrap()["ok"],
        true
    );

    // Verify host callbacks were actually exercised over stdio.
    let counts: HashMap<String, usize> =
        h.host_calls.iter().fold(HashMap::new(), |mut acc, (m, _)| {
            *acc.entry(m.clone()).or_insert(0) += 1;
            acc
        });
    assert!(counts.get("createSession").copied().unwrap_or(0) >= 3);
    assert!(counts.get("deliverMessage").copied().unwrap_or(0) >= 5);
    assert!(counts.get("listWorkspaces").copied().unwrap_or(0) >= 2);
    assert!(counts.get("ensureWorkspaceSeat").copied().unwrap_or(0) >= 3);

    // 7. Clean EOF shutdown + WAL durability check
    let status = h.close_eof().await;
    assert!(
        status.success(),
        "expected clean exit 0 on EOF, got {status}"
    );

    let reopened = Store::open(&state_dir).unwrap();
    assert_eq!(reopened.list_tasks().unwrap().len(), 2);
    let active_after = reopened.list_active_turns().unwrap();
    assert!(active_after.contains(&"rs-1".to_string()));
}
