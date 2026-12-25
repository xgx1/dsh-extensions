//! `dsh-task-manager-core` — unified Rust core binary over bidirectional NDJSON stdio.

use dsh_task_manager_core::bridge::{BoxFuture, HostBridge};
use dsh_task_manager_core::models::{ErrorCode, OrchestratorError, Result};
use dsh_task_manager_core::orchestrator::{EngineConfig, TaskManagerEngine};
use dsh_task_manager_core::rpc::{RequestHandler, dispatch_rpc, serve_stdio};
use dsh_task_manager_core::store::Store;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

fn env_var(env: &dyn Fn(&str) -> Option<String>, key: &str) -> Option<String> {
    env(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn dsh_home(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    env_var(env, "DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| env_var(env, "HOME").map(|home| PathBuf::from(home).join(".dsh")))
}

fn resolve_state_dir(
    cli_arg: Option<String>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<PathBuf> {
    if let Some(dir) = cli_arg
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        return Ok(PathBuf::from(dir));
    }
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

fn cli_state_dir_arg() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--state-dir" {
            return args.next();
        }
        if let Some(val) = arg.strip_prefix("--state-dir=") {
            return Some(val.to_string());
        }
    }
    None
}

fn process_env() -> impl Fn(&str) -> Option<String> {
    |key: &str| std::env::var(key).ok()
}

fn build_handler(engine: Arc<TaskManagerEngine>) -> RequestHandler {
    Arc::new(
        move |method: String, params: Value| -> BoxFuture<'static, Result<Value>> {
            let engine = Arc::clone(&engine);
            Box::pin(async move { dispatch_rpc(engine.as_ref(), &method, params).await })
        },
    )
}

async fn run() -> std::result::Result<(), String> {
    let env = process_env();
    let dir = resolve_state_dir(cli_state_dir_arg(), &env).map_err(|e| e.message)?;
    let process_cwd = std::env::current_dir().map_err(|e| format!("cwd unavailable: {e}"))?;
    let store = Arc::new(Store::open(&dir).map_err(|e| e.message)?);
    let cfg = EngineConfig {
        process_cwd,
        home_dir: env_var(&env, "HOME").map(PathBuf::from),
    };
    let store_for_engine = Arc::clone(&store);
    let make = move |bridge: Arc<dyn HostBridge>| -> RequestHandler {
        build_handler(Arc::new(TaskManagerEngine::new(
            store_for_engine,
            bridge,
            cfg,
        )))
    };
    eprintln!(
        "[core] stdio rpc up, state dir {}",
        store.state_dir().display()
    );
    let res = serve_stdio(tokio::io::stdin(), tokio::io::stdout(), make).await;
    store.checkpoint_truncate();
    res.map_err(|e| format!("stdio rpc loop failed: {e}"))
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
    use super::resolve_state_dir;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: BTreeMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn resolves_state_dir_precedence() {
        assert_eq!(
            resolve_state_dir(Some("/cli".into()), &env(&[("HOME", "/h")])).unwrap(),
            PathBuf::from("/cli")
        );
        assert_eq!(
            resolve_state_dir(
                None,
                &env(&[("HOME", "/h"), ("DSH_TASK_MANAGER_STATE_DIR", "/env")])
            )
            .unwrap(),
            PathBuf::from("/env")
        );
        assert_eq!(
            resolve_state_dir(None, &env(&[("HOME", "/h"), ("DSH_HOME", "/dsh")])).unwrap(),
            PathBuf::from("/dsh/task-manager")
        );
        assert_eq!(
            resolve_state_dir(None, &env(&[("HOME", "/h")])).unwrap(),
            PathBuf::from("/h/.dsh/task-manager")
        );
        assert!(resolve_state_dir(None, &env(&[])).is_err());
    }
}
