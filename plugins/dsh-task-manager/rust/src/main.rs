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

// A non-empty, trimmed environment value (blank counts as unset).
fn env_var(env: &dyn Fn(&str) -> Option<String>, key: &str) -> Option<String> {
    env(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// DSH home: `DSH_HOME`, else `$HOME/.dsh` — the harness default, NOT `$HOME`
/// itself. The production launcher exports no `DSH_HOME`, so falling back to a
/// bare `$HOME` silently pointed the store at `~/task-manager` and lost every task.
fn dsh_home(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    env_var(env, "DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| env_var(env, "HOME").map(|home| PathBuf::from(home).join(".dsh")))
}

/// `DSH_TASK_MANAGER_STATE_DIR` → `<dsh home>/task-manager`.
fn state_dir(env: &dyn Fn(&str) -> Option<String>) -> Result<PathBuf> {
    if let Some(dir) = env_var(env, "DSH_TASK_MANAGER_STATE_DIR") {
        return Ok(PathBuf::from(dir));
    }
    let home = dsh_home(env).ok_or_else(|| {
        OrchestratorError::new(
            ErrorCode::InvalidInput,
            "set DSH_TASK_MANAGER_STATE_DIR (or DSH_HOME/HOME) so the store has a home",
        )
    })?;
    Ok(home.join("task-manager"))
}

fn process_env() -> impl Fn(&str) -> Option<String> {
    |key: &str| std::env::var(key).ok()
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
    let dir = state_dir(&process_env()).map_err(|e| e.message)?;
    let process_cwd = std::env::current_dir().map_err(|e| format!("cwd unavailable: {e}"))?;
    let store = Store::open(&dir).map_err(|e| e.message)?;
    let env = process_env();
    let cfg = EngineConfig {
        process_cwd,
        home_dir: env_var(&env, "HOME").map(PathBuf::from),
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

#[cfg(test)]
mod tests {
    use super::{dsh_home, state_dir};
    use std::collections::BTreeMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: BTreeMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn state_dir_defaults_to_dot_dsh_under_home() {
        let dir = state_dir(&env(&[("HOME", "/home/u")])).unwrap();
        assert_eq!(dir, std::path::PathBuf::from("/home/u/.dsh/task-manager"));
    }

    #[test]
    fn state_dir_prefers_home_over_os_home() {
        let dir = state_dir(&env(&[("HOME", "/home/u"), ("DSH_HOME", "/home/u/.dsh-dev")])).unwrap();
        assert_eq!(dir, std::path::PathBuf::from("/home/u/.dsh-dev/task-manager"));
        let home = dsh_home(&env(&[("HOME", "/home/u"), ("DSH_HOME", "/home/u/.dsh-dev")])).unwrap();
        assert_eq!(home, std::path::PathBuf::from("/home/u/.dsh-dev"));
    }

    #[test]
    fn explicit_state_dir_wins_and_blank_is_unset() {
        let dir = state_dir(&env(&[("HOME", "/home/u"), ("DSH_TASK_MANAGER_STATE_DIR", "/srv/tm")])).unwrap();
        assert_eq!(dir, std::path::PathBuf::from("/srv/tm"));
        let dir = state_dir(&env(&[("HOME", "/home/u"), ("DSH_TASK_MANAGER_STATE_DIR", "  ")])).unwrap();
        assert_eq!(dir, std::path::PathBuf::from("/home/u/.dsh/task-manager"));
    }

    #[test]
    fn no_home_is_an_error_not_a_bare_relative_path() {
        assert!(state_dir(&env(&[])).is_err());
    }
}
