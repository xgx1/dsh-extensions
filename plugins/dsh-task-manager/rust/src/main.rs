//! dsh-task-manager-core — the whole task-manager brain as one stdio process.
//!
//! Wire protocol (both directions, one JSON object per line):
//!   node -> rust   {"type":"req","id":N,"method":"...","params":{...}}
//!   rust -> node   {"type":"res","id":N,"result":{...}} / {"error":{code,message,status}}
//!   rust -> node   {"type":"host_req","id":N,"method":"createSession","params":{...}}
//!   node -> rust   {"type":"host_res","id":N,"result":{...}} / {"error":{...}}
//!
//! Methods served here:
//!   engine.ping  -> { ok, stateDir, dbPath, version }
//!   tool.specs   -> ToolSpec[]        (the 14 task_* definitions)
//!   tool.call    -> { data, text }    (params: name, args, callerSessionId?)
//!   http.handle  -> HttpResponse      (params: HttpRequest)

use dsh_task_manager_core::bridge::{BoxFuture, HostBridge};
use dsh_task_manager_core::http_router::{handle_http, HttpRequest};
use dsh_task_manager_core::models::{ErrorCode, OrchestratorError, Result};
use dsh_task_manager_core::orchestrator::{EngineConfig, TaskManagerEngine};
use dsh_task_manager_core::rpc::{serve_stdio, RequestHandler};
use dsh_task_manager_core::store::Store;
use dsh_task_manager_core::tools_api::{call_tool, tool_specs};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn state_dir() -> Result<PathBuf> {
    if let Some(dir) = env_path("DSH_TASK_MANAGER_STATE_DIR") {
        return Ok(dir);
    }
    let home = env_path("DSH_HOME").or_else(|| env_path("HOME")).ok_or_else(|| {
        OrchestratorError::new(
            ErrorCode::InvalidInput,
            "set DSH_TASK_MANAGER_STATE_DIR (or DSH_HOME/HOME) so the store has a home",
        )
    })?;
    Ok(home.join("task-manager"))
}

async fn dispatch(engine: &TaskManagerEngine, method: &str, params: Value) -> Result<Value> {
    let internal = |e: serde_json::Error| OrchestratorError::new(ErrorCode::InternalError, e.to_string());
    match method {
        "engine.ping" => Ok(json!({
            "ok": true,
            "stateDir": engine.state_dir().to_string_lossy(),
            "version": env!("CARGO_PKG_VERSION"),
        })),
        "tool.specs" => serde_json::to_value(tool_specs()).map_err(internal),
        "tool.call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("").trim();
            if name.is_empty() {
                return Err(OrchestratorError::new(ErrorCode::InvalidInput, "tool.call needs name"));
            }
            let args = match params.get("args") {
                Some(Value::Null) | None => json!({}),
                Some(other) => other.clone(),
            };
            let caller = params
                .get("callerSessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let out = call_tool(engine, name, args, caller).await?;
            serde_json::to_value(out).map_err(internal)
        }
        "http.routes" => serde_json::to_value(dsh_task_manager_core::http_router::route_paths()).map_err(internal),
        "http.handle" => {
            let req: HttpRequest = serde_json::from_value(params).map_err(|e| {
                OrchestratorError::new(ErrorCode::InvalidInput, format!("bad HttpRequest: {e}"))
            })?;
            let res = handle_http(engine, req).await;
            serde_json::to_value(res).map_err(internal)
        }
        other => Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("unknown method {other}"),
        )),
    }
}

fn build_handler(engine: Arc<TaskManagerEngine>) -> RequestHandler {
    Arc::new(move |method: String, params: Value| -> BoxFuture<Result<Value>> {
        let engine = engine.clone();
        Box::pin(async move { dispatch(engine.as_ref(), &method, params).await })
    })
}

async fn run() -> std::result::Result<(), String> {
    let dir = state_dir().map_err(|e| e.message)?;
    let process_cwd = std::env::current_dir().map_err(|e| format!("cwd unavailable: {e}"))?;
    let store = Store::open(&dir).map_err(|e| e.message)?;
    let cfg = EngineConfig {
        process_cwd,
        home_dir: env_path("DSH_HOME").or_else(|| env_path("HOME")),
    };
    let store = Arc::new(store);
    let state_dir_owned = store.state_dir().to_path_buf();
    let make = move |bridge: Arc<dyn HostBridge>| -> RequestHandler {
        build_handler(Arc::new(TaskManagerEngine::new(store.clone(), bridge, cfg.clone())))
    };
    eprintln!("[core] stdio rpc up, state dir {}", state_dir_owned.display());
    serve_stdio(tokio::io::stdin(), tokio::io::stdout(), make)
        .await
        .map_err(|e| format!("stdio rpc loop failed: {e}"))
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("[core] fatal: {err}");
        std::process::exit(1);
    }
}
