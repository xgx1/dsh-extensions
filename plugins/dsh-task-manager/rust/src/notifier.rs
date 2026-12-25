//! notifier.rs — OS notification channels for task-manager alerts.
//!
//! Three complementary channels, all non-focus-stealing:
//! - pstool-desktop --notice : self-drawn floating card (focus:false, open-focused false in
//!   niri rules), pinned to the PRODUCTION desktop env on purpose (dsh-web's inherited
//!   Wayland/NIRI env may point at a dead agent desktop; never use niri focus/workspace).
//! - notify-send -p -a dsh-task-manager : swaync history + waybar count, even under DND.
//! - canberra-gtk-play : optional sound, default off.
//!
//! Every external command goes through the CommandRunner trait so unit tests assert the
//! exact argv/env and that timeouts/missing binaries never panic or block scheduling.

use crate::alerts::{AlertSeverity, DeliveryLimiter, NotifyPlan};
use std::process::{Command, Stdio};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

pub const POPUP_DISPLAY_MS: i64 = 8_000;
const NOTIFY_SEND_TIMEOUT_MS: u64 = 3_000;
const SOUND_TIMEOUT_MS: u64 = 3_000;
const DND_TIMEOUT_MS: u64 = 2_000;
const DND_CACHE_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    /// Overrides applied on top of the inherited process env.
    pub env: Vec<(String, String)>,
    /// Agent-desktop vars dropped so the popup can never land on a dead agent desktop.
    pub env_remove: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandOutcome {
    Exited {
        code: Option<i32>,
        stdout: String,
        stderr: String,
    },
    TimedOut,
    SpawnFailed(String),
    Disabled,
}

impl CommandOutcome {
    pub fn ok(&self) -> bool {
        matches!(
            self,
            CommandOutcome::Exited { code: Some(0), .. }
                | CommandOutcome::Exited { code: None, .. }
        )
    }
}

pub trait CommandRunner: Send + Sync {
    /// Run to completion, killing the child if it outlives timeout_ms.
    fn run(&self, spec: &CommandSpec, timeout_ms: u64) -> CommandOutcome;
    /// Spawn detached without waiting (the 8s auto-closing popup window).
    fn spawn(&self, spec: &CommandSpec) -> CommandOutcome;
}

/// Real process runner.
#[derive(Debug, Default)]
pub struct SystemRunner;

fn base_command(spec: &CommandSpec) -> Command {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args);
    for key in &spec.env_remove {
        cmd.env_remove(key);
    }
    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    cmd.stdin(Stdio::null());
    cmd
}

impl CommandRunner for SystemRunner {
    fn run(&self, spec: &CommandSpec, timeout_ms: u64) -> CommandOutcome {
        let mut cmd = base_command(spec);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return CommandOutcome::SpawnFailed(e.to_string()),
        };
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    use std::io::Read;
                    let mut stdout = String::new();
                    let mut stderr = String::new();
                    if let Some(mut out) = child.stdout.take() {
                        let _ = out.read_to_string(&mut stdout);
                    }
                    if let Some(mut err) = child.stderr.take() {
                        let _ = err.read_to_string(&mut stderr);
                    }
                    return CommandOutcome::Exited {
                        code: status.code(),
                        stdout,
                        stderr,
                    };
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return CommandOutcome::TimedOut;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return CommandOutcome::SpawnFailed(e.to_string()),
            }
        }
    }

    fn spawn(&self, spec: &CommandSpec) -> CommandOutcome {
        let mut cmd = base_command(spec);
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
        match cmd.spawn() {
            Ok(mut child) => {
                // Reap the short-lived popup process so it never lingers as a zombie.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                CommandOutcome::Exited {
                    code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                }
            }
            Err(e) => CommandOutcome::SpawnFailed(e.to_string()),
        }
    }
}

/// Used in unit-test builds and when DSH_TASK_MANAGER_NOTIFY=off: no side effects.
#[derive(Debug, Default)]
pub struct NoopRunner;

impl CommandRunner for NoopRunner {
    fn run(&self, _spec: &CommandSpec, _timeout_ms: u64) -> CommandOutcome {
        CommandOutcome::Disabled
    }
    fn spawn(&self, _spec: &CommandSpec) -> CommandOutcome {
        CommandOutcome::Disabled
    }
}

/// Deterministic test runner: records every call and answers swaync DND queries.
#[derive(Debug, Default)]
pub struct RecordingRunner {
    pub calls: Mutex<Vec<CommandSpec>>,
    pub dnd: bool,
    /// Program name that should simulate a missing binary.
    pub missing_program: Option<String>,
}

impl RecordingRunner {
    pub fn calls(&self) -> Vec<CommandSpec> {
        self.calls.lock().unwrap().clone()
    }
    pub fn programs(&self) -> Vec<String> {
        self.calls().into_iter().map(|c| c.program).collect()
    }
}

impl CommandRunner for RecordingRunner {
    fn run(&self, spec: &CommandSpec, _timeout_ms: u64) -> CommandOutcome {
        self.calls.lock().unwrap().push(spec.clone());
        if spec.program == "swaync-client" {
            return CommandOutcome::Exited {
                code: Some(0),
                stdout: if self.dnd {
                    "true".into()
                } else {
                    "false".into()
                },
                stderr: String::new(),
            };
        }
        if self.missing_program.as_deref() == Some(spec.program.as_str()) {
            return CommandOutcome::SpawnFailed("no such program".into());
        }
        CommandOutcome::Exited {
            code: Some(0),
            stdout: "1".into(),
            stderr: String::new(),
        }
    }

    fn spawn(&self, spec: &CommandSpec) -> CommandOutcome {
        self.calls.lock().unwrap().push(spec.clone());
        if self.missing_program.as_deref() == Some(spec.program.as_str()) {
            return CommandOutcome::SpawnFailed("no such program".into());
        }
        CommandOutcome::Exited {
            code: Some(0),
            stdout: String::new(),
            stderr: String::new(),
        }
    }
}

/// Pinned production-desktop environment used when spawning the popup window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEnv {
    pub wayland_display: String,
    pub display: String,
    pub niri_socket: Option<String>,
}

fn current_uid() -> u32 {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata("/proc/self")
        .map(|m| m.uid())
        .unwrap_or(1000)
}

fn pid_alive(pid: u32) -> bool {
    std::path::Path::new(&format!("/proc/{pid}")).exists()
}

/// List alive niri sockets for wayland-1 under the runtime dir (dead PIDs skipped).
fn alive_niri_wayland1_sockets(runtime_dir: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(runtime_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(sock) = pick_alive_niri_socket(std::slice::from_ref(&name), &pid_alive) {
            out.push(format!("{runtime_dir}/{sock}"));
        }
    }
    out.sort();
    out
}

/// Pure helper: pick the first niri.wayland-1.<pid>.sock whose pid is alive.
pub fn pick_alive_niri_socket(names: &[String], alive: &dyn Fn(u32) -> bool) -> Option<String> {
    for name in names {
        let Some(rest) = name.strip_prefix("niri.wayland-1.") else {
            continue;
        };
        let Some(pid_raw) = rest.strip_suffix(".sock") else {
            continue;
        };
        let Ok(pid) = pid_raw.parse::<u32>() else {
            continue;
        };
        if alive(pid) {
            return Some(name.clone());
        }
    }
    None
}

/// Resolve the production desktop env. Never trusts the inherited WAYLAND_DISPLAY /
/// NIRI_SOCKET from dsh-web (那些可能指向已死的 agent 桌面), always verifies liveness.
pub fn resolve_prod_desktop() -> Option<DesktopEnv> {
    let runtime = std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("/run/user/{}", current_uid()));
    if let (Ok(ns), Ok(wl)) = (
        std::env::var("PROD_NIRI_SOCKET"),
        std::env::var("PROD_WAYLAND_DISPLAY"),
    ) && std::path::Path::new(&ns).exists()
    {
        return Some(DesktopEnv {
            wayland_display: wl,
            display: std::env::var("PROD_DISPLAY").unwrap_or_else(|_| ":0".into()),
            niri_socket: Some(ns),
        });
    }
    let wayland = format!("{runtime}/wayland-1");
    if !std::path::Path::new(&wayland).exists() {
        return None;
    }
    let sock = alive_niri_wayland1_sockets(&runtime).into_iter().next()?;
    Some(DesktopEnv {
        wayland_display: "wayland-1".into(),
        display: ":0".into(),
        niri_socket: Some(sock),
    })
}

const AGENT_ENV_VARS: [&str; 8] = [
    "AGENT_DESKTOP",
    "AGENT_DESKTOP_KEY",
    "AGENT_DESKTOP_WORKSPACE",
    "AGENT_DESKTOP_WAYLAND",
    "AGENT_DESKTOP_DISPLAY",
    "AGENT_DESKTOP_NIRI_SOCKET",
    "AGENT_DESKTOP_NIRI_PID",
    "AGENT_DESKTOP_FAILED",
];

pub fn popup_spec(text: &str, desktop: &DesktopEnv) -> CommandSpec {
    let program = std::env::var("DSH_TASK_MANAGER_PSTOOL_DESKTOP")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| format!("{h}/.local/bin/pstool-desktop"))
                .filter(|p| std::path::Path::new(p).exists())
        })
        .unwrap_or_else(|| "pstool-desktop".into());
    let mut env = vec![
        (
            "WAYLAND_DISPLAY".to_string(),
            desktop.wayland_display.clone(),
        ),
        ("DISPLAY".to_string(), desktop.display.clone()),
        ("XDG_CURRENT_DESKTOP".to_string(), "niri".to_string()),
        ("XDG_SESSION_TYPE".to_string(), "wayland".to_string()),
    ];
    if let Some(sock) = &desktop.niri_socket {
        env.push(("NIRI_SOCKET".to_string(), sock.clone()));
    }
    CommandSpec {
        program,
        args: vec![
            "--notice".into(),
            text.to_string(),
            "--seconds".into(),
            "8".into(),
        ],
        env,
        env_remove: AGENT_ENV_VARS.iter().map(|s| s.to_string()).collect(),
    }
}

pub fn notify_send_spec(text: &str, severity: AlertSeverity) -> CommandSpec {
    let urgency = match severity {
        AlertSeverity::Urgent => "critical",
        _ => "normal",
    };
    CommandSpec {
        program: "notify-send".into(),
        args: vec![
            "-a".into(),
            "dsh-task-manager".into(),
            "-u".into(),
            urgency.into(),
            "-p".into(),
            "任务台提醒".into(),
            text.to_string(),
        ],
        env: Vec::new(),
        env_remove: Vec::new(),
    }
}

pub fn sound_spec() -> CommandSpec {
    CommandSpec {
        program: "canberra-gtk-play".into(),
        args: vec!["-i".into(), "message-new-instant".into()],
        env: Vec::new(),
        env_remove: Vec::new(),
    }
}

pub fn dnd_query_spec() -> CommandSpec {
    CommandSpec {
        program: "swaync-client".into(),
        args: vec!["-D".into()],
        env: Vec::new(),
        env_remove: Vec::new(),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeliveryOutcome {
    pub delivered: bool,
    pub popup: Option<CommandOutcome>,
    pub notify_send: Option<CommandOutcome>,
    pub sound: Option<CommandOutcome>,
    pub popup_skipped_reason: Option<String>,
}

/// Process-wide notifier: runner injection + delivery limiter/runtime state.
pub struct Notifier {
    runner: RwLock<std::sync::Arc<dyn CommandRunner>>,
    limiter: Mutex<DeliveryLimiter>,
    desktop: Mutex<Option<Option<DesktopEnv>>>,
}

impl Notifier {
    pub fn new(runner: std::sync::Arc<dyn CommandRunner>) -> Self {
        Self {
            runner: RwLock::new(runner),
            limiter: Mutex::new(DeliveryLimiter::default()),
            desktop: Mutex::new(None),
        }
    }

    /// Runner used by default: Noop under unit-test builds, env-gated SystemRunner otherwise.
    pub fn default_runner() -> std::sync::Arc<dyn CommandRunner> {
        #[cfg(test)]
        {
            std::sync::Arc::new(NoopRunner)
        }
        #[cfg(not(test))]
        {
            match std::env::var("DSH_TASK_MANAGER_NOTIFY").ok().as_deref() {
                Some("0") | Some("off") | Some("false") => std::sync::Arc::new(NoopRunner),
                _ => std::sync::Arc::new(SystemRunner),
            }
        }
    }

    pub fn set_runner(&self, runner: std::sync::Arc<dyn CommandRunner>) {
        *self.runner.write().unwrap() = runner;
    }

    fn runner(&self) -> std::sync::Arc<dyn CommandRunner> {
        std::sync::Arc::clone(&*self.runner.read().unwrap())
    }

    /// Force a desktop env (tests); None = lazily resolve the production desktop.
    pub fn set_desktop_env(&self, env: Option<DesktopEnv>) {
        *self.desktop.lock().unwrap() = Some(env);
    }

    fn desktop_env(&self) -> Option<DesktopEnv> {
        let cached = self.desktop.lock().unwrap().clone();
        match cached {
            Some(env) => env,
            None => {
                let resolved = resolve_prod_desktop();
                *self.desktop.lock().unwrap() = Some(resolved.clone());
                resolved
            }
        }
    }

    /// Current limiter snapshot, refreshing the swaync DND cache when stale.
    pub fn limiter_at(&self, now: i64) -> DeliveryLimiter {
        self.refresh_dnd(now);
        self.limiter.lock().unwrap().clone()
    }

    pub fn set_dnd_for_test(&self, dnd: bool, now: i64) {
        let mut lim = self.limiter.lock().unwrap();
        lim.dnd = dnd;
        lim.dnd_checked_at = now;
    }

    fn refresh_dnd(&self, now: i64) {
        let stale = {
            let lim = self.limiter.lock().unwrap();
            lim.dnd_checked_at == 0 || now.saturating_sub(lim.dnd_checked_at) >= DND_CACHE_MS
        };
        if !stale {
            return;
        }
        let outcome = self.runner().run(&dnd_query_spec(), DND_TIMEOUT_MS);
        let dnd = match &outcome {
            CommandOutcome::Exited {
                code: Some(0),
                stdout,
                ..
            } => stdout.trim() == "true",
            _ => false,
        };
        let mut lim = self.limiter.lock().unwrap();
        lim.dnd = dnd;
        lim.dnd_checked_at = now;
    }

    /// Execute the channel plan and update the rate limiter. Returns what fired.
    pub fn execute(&self, plan: &NotifyPlan, now: i64) -> DeliveryOutcome {
        let mut outcome = DeliveryOutcome::default();
        if plan.deliveries.is_empty() {
            return outcome;
        }
        let runner = self.runner();
        if let Some(text) = &plan.popup_text {
            match self.desktop_env() {
                Some(desktop) => {
                    let spec = popup_spec(text, &desktop);
                    let res = runner.spawn(&spec);
                    if res.ok() {
                        outcome.delivered = true;
                        let mut lim = self.limiter.lock().unwrap();
                        lim.last_popup_at = Some(now);
                        lim.popup_busy_until = now + POPUP_DISPLAY_MS;
                        lim.popup_times_last_hour.push(now);
                        let hour_ago = now - 3_600_000;
                        lim.popup_times_last_hour.retain(|t| *t >= hour_ago);
                    } else {
                        eprintln!("[notify] popup failed: {res:?}");
                    }
                    outcome.popup = Some(res);
                }
                None => {
                    eprintln!("[notify] popup skipped: production desktop socket not found");
                    outcome.popup_skipped_reason = Some("no production desktop".into());
                }
            }
        }
        if let Some(text) = &plan.notify_send_text {
            let severity = plan.notify_send_urgency.unwrap_or(AlertSeverity::Attention);
            let res = runner.run(&notify_send_spec(text, severity), NOTIFY_SEND_TIMEOUT_MS);
            if res.ok() {
                outcome.delivered = true;
            } else {
                eprintln!("[notify] notify-send failed: {res:?}");
            }
            outcome.notify_send = Some(res);
        }
        if plan.play_sound {
            let res = runner.run(&sound_spec(), SOUND_TIMEOUT_MS);
            if res.ok() {
                outcome.delivered = true;
                self.limiter.lock().unwrap().last_sound_at = Some(now);
            }
            outcome.sound = Some(res);
        }
        if outcome.delivered {
            self.limiter.lock().unwrap().last_batch_at = Some(now);
        }
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alerts::{AlertKind, NotifyConfig, NotifyDecision, NotifyPlan};

    fn sample_plan() -> NotifyPlan {
        NotifyPlan {
            deliveries: vec![NotifyDecision {
                key: "k1".into(),
                kind: AlertKind::Failed,
                severity: AlertSeverity::Urgent,
                project: "/p".into(),
                title: "任务失败".into(),
                detail: "重试上限".into(),
            }],
            popup_text: Some("任务台：任务失败 — 重试上限".into()),
            notify_send_text: Some("任务失败 — 重试上限".into()),
            notify_send_urgency: Some(AlertSeverity::Urgent),
            play_sound: false,
        }
    }

    fn notifier_with_recorder() -> (std::sync::Arc<RecordingRunner>, Notifier) {
        let rec = std::sync::Arc::new(RecordingRunner {
            dnd: false,
            ..Default::default()
        });
        let n = Notifier::new(rec.clone());
        n.set_desktop_env(Some(DesktopEnv {
            wayland_display: "wayland-1".into(),
            display: ":0".into(),
            niri_socket: Some("/run/user/1000/niri.wayland-1.123.sock".into()),
        }));
        (rec, n)
    }

    #[test]
    fn execute_spawns_pinned_popup_and_notify_send_with_exact_argv() {
        let (rec, notifier) = notifier_with_recorder();
        let outcome = notifier.execute(&sample_plan(), 1_000);
        assert!(outcome.delivered);
        let calls = rec.calls();
        assert_eq!(calls.len(), 2, "one popup + one notify-send: {calls:?}");
        let popup = calls
            .iter()
            .find(|c| c.program.ends_with("pstool-desktop"))
            .unwrap();
        assert_eq!(popup.args[0], "--notice");
        assert_eq!(popup.args[1], "任务台：任务失败 — 重试上限");
        assert_eq!(popup.args[2], "--seconds");
        assert_eq!(popup.args[3], "8");
        let env = |k: &str| {
            popup
                .env
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.clone())
        };
        assert_eq!(env("WAYLAND_DISPLAY").as_deref(), Some("wayland-1"));
        assert_eq!(env("DISPLAY").as_deref(), Some(":0"));
        assert_eq!(
            env("NIRI_SOCKET").as_deref(),
            Some("/run/user/1000/niri.wayland-1.123.sock")
        );
        assert!(popup.env_remove.contains(&"AGENT_DESKTOP".to_string()));

        let ns = calls.iter().find(|c| c.program == "notify-send").unwrap();
        assert_eq!(
            ns.args,
            vec![
                "-a",
                "dsh-task-manager",
                "-u",
                "critical",
                "-p",
                "任务台提醒",
                "任务失败 — 重试上限"
            ]
        );
        // Rate limiter updated: popup gap and hourly budget.
        let lim = notifier.limiter_at(1_000);
        assert_eq!(lim.last_popup_at, Some(1_000));
        assert!(lim.popup_times_last_hour.contains(&1_000));
        assert_eq!(lim.last_batch_at, Some(1_000));
    }

    #[test]
    fn missing_desktop_skips_popup_but_still_sends_notify_send() {
        let rec = std::sync::Arc::new(RecordingRunner::default());
        let notifier = Notifier::new(rec.clone());
        notifier.set_desktop_env(None);
        let outcome = notifier.execute(&sample_plan(), 2_000);
        assert!(outcome.delivered, "notify-send still counts as delivered");
        assert!(outcome.popup_skipped_reason.is_some());
        let calls = rec.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].program, "notify-send");
    }

    #[test]
    fn missing_binary_does_not_panic_and_reports_not_delivered() {
        let rec = std::sync::Arc::new(RecordingRunner {
            missing_program: Some("notify-send".into()),
            dnd: false,
            ..Default::default()
        });
        let notifier = Notifier::new(rec);
        notifier.set_desktop_env(Some(DesktopEnv {
            wayland_display: "wayland-1".into(),
            display: ":0".into(),
            niri_socket: None,
        }));
        let mut plan = sample_plan();
        plan.popup_text = None; // only notify-send path
        let outcome = notifier.execute(&plan, 3_000);
        assert!(!outcome.delivered);
        assert_eq!(notifier.limiter_at(3_000).last_batch_at, None);
    }

    #[test]
    fn dnd_query_cached_for_60s_and_only_run_once() {
        let rec = std::sync::Arc::new(RecordingRunner {
            dnd: true,
            ..Default::default()
        });
        let notifier = Notifier::new(rec.clone());
        let lim = notifier.limiter_at(10_000);
        assert!(lim.dnd);
        let _ = notifier.limiter_at(20_000);
        let dnd_calls = rec
            .calls()
            .iter()
            .filter(|c| c.program == "swaync-client")
            .count();
        assert_eq!(dnd_calls, 1, "DND probe must be cached for 60s");
        let _ = notifier.limiter_at(10_000 + DND_CACHE_MS + 1);
        let dnd_calls2 = rec
            .calls()
            .iter()
            .filter(|c| c.program == "swaync-client")
            .count();
        assert_eq!(dnd_calls2, 2, "re-probed after cache expires");
    }

    #[test]
    fn sound_only_when_plan_requests_and_updates_last_sound() {
        let (rec, notifier) = notifier_with_recorder();
        let mut plan = sample_plan();
        plan.popup_text = None;
        plan.notify_send_text = None;
        plan.play_sound = true;
        let outcome = notifier.execute(&plan, 5_000);
        assert!(outcome.delivered);
        assert_eq!(rec.programs(), vec!["canberra-gtk-play".to_string()]);
        assert_eq!(notifier.limiter_at(5_000).last_sound_at, Some(5_000));
    }

    #[test]
    fn empty_plan_is_a_noop() {
        let (rec, notifier) = notifier_with_recorder();
        let outcome = notifier.execute(&NotifyPlan::default(), 1_000);
        assert!(!outcome.delivered);
        assert!(rec.calls().is_empty());
    }

    #[test]
    fn popup_spec_never_passes_focus_or_workspace_switching_actions() {
        let spec = popup_spec(
            "hello",
            &DesktopEnv {
                wayland_display: "wayland-1".into(),
                display: ":0".into(),
                niri_socket: None,
            },
        );
        let joined = format!("{} {}", spec.program, spec.args.join(" "));
        assert!(!joined.contains("focus"));
        assert!(!joined.contains("workspace"));
        assert!(!joined.contains("niri"));
    }

    #[test]
    fn pick_alive_socket_ignores_dead_pids() {
        let names = vec![
            "niri.wayland-5.2723542.sock".to_string(),
            "niri.wayland-1.3317.sock".to_string(),
        ];
        let picked = pick_alive_niri_socket(&names, &|pid| pid == 3317);
        assert_eq!(picked.as_deref(), Some("niri.wayland-1.3317.sock"));
        assert_eq!(pick_alive_niri_socket(&names, &|_| false), None);
        assert_eq!(
            pick_alive_niri_socket(&["not-a-socket".to_string()], &|_| true),
            None
        );
    }

    #[test]
    fn notify_config_defaults_are_conservative() {
        let cfg = NotifyConfig::default();
        assert!(cfg.enabled);
        assert!(!cfg.channels.sound, "sound must be off by default");
        assert!(cfg.bypass_dnd.urgent);
        assert!(!cfg.bypass_dnd.attention);
        assert_eq!(cfg.thresholds.popup_max_per_hour, 4);
        assert_eq!(cfg.thresholds.popup_min_gap_seconds, 30);
    }
}
