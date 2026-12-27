//! dsh-key-pool-core: Rust port of the local auto-router service.

use std::process::ExitCode;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use dsh_key_pool_core::config::load_config;
use dsh_key_pool_core::engine::Router;
use dsh_key_pool_core::image::{ImageShrinkOptions, ImageShrinker};
use dsh_key_pool_core::usage::UsageLedger;

fn usage() -> &'static str {
    "dsh-key-pool-core — local model router (multi-account pools, concurrency gate, cooldown/failover)\n\nUSAGE:\n  dsh-key-pool-core [--config <path>] [--extra <path>] [--selftest]\n  dsh-key-pool-core --help | --version\n\nENV: AUTO_ROUTER_CONFIG, AUTO_ROUTER_EXTRA, AUTO_ROUTER_EXTRA_CREDENTIALS, AUTO_ROUTER_USAGE_LEDGER,\n     AUTO_ROUTER_STATE, AUTO_ROUTER_PINS, AUTO_ROUTER_LOGIN_SCRIPT, AUTO_ROUTER_NODE, AUTO_ROUTER_NOTIFY_CMD"
}

fn parse_args() -> (Option<String>, Option<String>, bool, bool, bool) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut config: Option<String> = None;
    let mut extra: Option<String> = None;
    let mut selftest = false;
    let mut help = false;
    let mut version = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--config" => { i += 1; if i < args.len() { config = Some(args[i].clone()); } }
            "--extra" => { i += 1; if i < args.len() { extra = Some(args[i].clone()); } }
            "--selftest" => selftest = true,
            "--help" | "-h" => help = true,
            "--version" | "-V" => version = true,
            other => {
                if let Some(v) = other.strip_prefix("--config=") { config = Some(v.to_string()); }
                else if let Some(v) = other.strip_prefix("--extra=") { extra = Some(v.to_string()); }
            }
        }
        i += 1;
    }
    (config, extra, selftest, help, version)
}

fn spawn_loops(router: Arc<Router>) {
    let cancel = router.cancel.clone();

    // state saver (debounce approximated by periodic dirty check)
    {
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                }
                if r.state_dirty.swap(false, Ordering::Relaxed) {
                    r.save_router_state(dsh_key_pool_core::text::now_ms());
                }
            }
        });
    }

    // pins saver
    {
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            let debounce = r.cfg.pins_save_debounce_ms.max(200) as u64;
            loop {
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(debounce)) => {}
                }
                if r.pins_dirty.swap(false, Ordering::Relaxed) {
                    r.save_pins(dsh_key_pool_core::text::now_ms());
                }
            }
        });
    }

    // usage ledger flush every 2s
    {
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
                r.ledger.flush();
            }
        });
    }

    // login check scheduler
    if router.cfg.login_check_enabled {
        dsh_key_pool_core::login::schedule_login_check(&router, 5_000);
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                }
                let next = r.next_login_check_at.load(Ordering::Relaxed);
                if next != 0 && dsh_key_pool_core::text::now_ms() >= next && !r.checking_all.load(Ordering::Relaxed) {
                    dsh_key_pool_core::login::start_login_check_all(r.clone(), false);
                }
            }
        });
    }

    // probe loop
    if router.cfg.probe_enabled {
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            loop {
                let next = r.next_probe_at.load(Ordering::Relaxed);
                let wait = (next - dsh_key_pool_core::text::now_ms()).max(0) as u64;
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                }
                if c.is_cancelled() { break; }
                dsh_key_pool_core::upstream::probe_all(r.clone(), false).await;
            }
        });
    }

    // usage polling loop
    if router.cfg.usage_enabled {
        let r = router.clone();
        let c = cancel.clone();
        tokio::spawn(async move {
            loop {
                let next = r.next_usage_at.load(Ordering::Relaxed);
                let wait = (next - dsh_key_pool_core::text::now_ms()).max(0) as u64;
                tokio::select! {
                    _ = c.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                }
                if c.is_cancelled() { break; }
                dsh_key_pool_core::quota::usage_all(r.clone()).await;
            }
        });
    }
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).expect("signal handler");
        let mut int = signal(SignalKind::interrupt()).expect("signal handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let (config_arg, extra_arg, selftest, help, version) = parse_args();
    if help { println!("{}", usage()); return ExitCode::SUCCESS; }
    if version { println!("dsh-key-pool-core 0.1.0"); return ExitCode::SUCCESS; }
    let (cfg, paths) = match load_config(config_arg.as_deref(), extra_arg.as_deref()) {
        Ok(v) => v,
        Err(e) => { eprintln!("[auto-router] {e}"); return ExitCode::FAILURE; }
    };
    let creds = dsh_key_pool_core::config::load_credentials_for(&paths);
    let ledger = Arc::new(UsageLedger::new(if selftest { None } else { Some(paths.usage_ledger.clone()) }));
    let shrinker = cfg.image_shrink.clone().map(|opts: ImageShrinkOptions| {
        Arc::new(ImageShrinker::new(opts, Box::new(|msg| println!("[auto-router] {msg}"))))
    });
    let router = Router::new(cfg, paths, creds, ledger, shrinker, !selftest, !selftest);
    if selftest {
        let ok = dsh_key_pool_core::selftest::run(router.clone()).await;
        return if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE };
    }
    if !router.cfg.quarantine_models.is_empty() || !router.cfg.quarantine_members.is_empty() {
        router.log(&format!(
            "quarantine: models={} members={}",
            router.cfg.quarantine_models.iter().map(|q| q.id.clone()).collect::<Vec<_>>().join(","),
            router.cfg.quarantine_members.iter().map(|q| q.id.clone()).collect::<Vec<_>>().join(",")
        ));
    }
    spawn_loops(router.clone());
    {
        let r = router.clone();
        tokio::spawn(async move {
            wait_for_signal().await;
            r.log("signal received, shutting down");
            r.cancel.cancel();
        });
    }
    let result = dsh_key_pool_core::server::serve(router.clone()).await;
    router.ledger.flush();
    router.save_router_state(dsh_key_pool_core::text::now_ms());
    router.save_pins(dsh_key_pool_core::text::now_ms());
    match result {
        Ok(_) => ExitCode::SUCCESS,
        Err(e) => { router.log(&format!("server error: {e}")); ExitCode::FAILURE }
    }
}
