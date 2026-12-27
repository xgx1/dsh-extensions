//! Config, credential and path loading (ported from the top of auto-router.mjs).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::image::ImageShrinkOptions;
use crate::text::parse_js_date;

#[derive(Clone, Debug, Default)]
pub struct LoginCfg {
    pub kind: String,
    pub email: Option<String>,
    pub email_ref: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct MemberCfg {
    pub id: String,
    pub label: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub key_ref: Option<String>,
    pub key: Option<String>,
    pub max_concurrent: Option<i64>,
    pub aa_score: Option<f64>,
    pub context_window: Option<i64>,
    pub reasoning_effort: Option<String>,
    pub reasoning_param: Option<String>,
    pub drop_body: Vec<String>,
    pub extra_body: Option<Value>,
    pub headers: Vec<(String, String)>,
    pub reject_tool_history: bool,
    pub usage_only: bool,
    pub max_tokens: Option<i64>,
    pub input: Option<Vec<String>>,
    pub omit_auth: bool,
    pub no_auth: bool,
    pub unlock_at: Option<i64>,
    pub usage_kind: Option<String>,
    pub usage_url: Option<String>,
    pub workspace_id: Option<String>,
    pub browser_port: Option<u16>,
    pub login: Option<LoginCfg>,
    pub login_enabled: bool,
}

#[derive(Clone, Debug, Default)]
pub struct PoolCfg {
    pub id: String,
    pub label: Option<String>,
    pub max_concurrent: Option<i64>,
    pub members: Vec<MemberCfg>,
}

#[derive(Clone, Debug, Default)]
pub struct ModelCfg {
    pub id: String,
    pub name: Option<String>,
    pub pools: Vec<String>,
    pub sticky: bool,
    pub fixed_session: bool,
    pub priority: bool,
    pub max_concurrent: Option<i64>,
    pub context_window: Option<i64>,
    pub max_tokens: Option<i64>,
    pub force_reasoning_effort: Option<String>,
}

#[derive(Clone, Debug)]
pub struct QuarantineEntry {
    pub id: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Cfg {
    pub host: String,
    pub port: u16,
    pub cooldown_ms: i64,
    pub probe_interval_ms: i64,
    pub probe_enabled: bool,
    pub usage_enabled: bool,
    pub usage_poll_ms: i64,
    pub browser_cdp_port: u16,
    pub login_retry_ms: i64,
    pub login_check_ms: i64,
    pub login_check_enabled: bool,
    pub login_failure_cooldown_ms: i64,
    pub wait_ms: i64,
    pub request_timeout_ms: i64,
    pub stream_request_timeout_ms: i64,
    pub timeout_cool_ms: i64,
    pub timeout_cool_max_ms: i64,
    pub timeout_hard_strikes: i64,
    pub timeout_hard_cool_ms: i64,
    pub abort_slow_ms: i64,
    pub slow_log_ms: i64,
    pub tpm_retry_delay_ms: i64,
    pub tpm_max_retries: i64,
    pub retry_delay_ms: i64,
    pub retry_max: i64,
    pub pin_keep_cool_ms: i64,
    pub pins_save_debounce_ms: i64,
    pub state_save_debounce_ms: i64,
    pub repin_borrow_threshold: i64,
    pub desktop_notify: bool,
    pub notify_command: Option<String>,
    pub agy_bin: String,
    pub image_shrink: Option<ImageShrinkOptions>,
    pub quarantine_models: Vec<QuarantineEntry>,
    pub quarantine_members: Vec<QuarantineEntry>,
    pub pools: Vec<PoolCfg>,
    pub models: Vec<ModelCfg>,
}

#[derive(Clone, Debug)]
pub struct Paths {
    pub config_path: PathBuf,
    pub extra_path: PathBuf,
    pub credentials_path: PathBuf,
    pub extra_credentials_path: PathBuf,
    pub usage_ledger: PathBuf,
    pub state_path: PathBuf,
    pub pins_path: PathBuf,
    pub login_script: PathBuf,
    pub agy_bin: String,
    pub node_bin: String,
    pub notify_cmd: String,
}

/// DSH home directory: $DSH_HOME when set, else $HOME/.dsh (lizi-ai runs with DSH_HOME).
fn dsh_home() -> PathBuf {
    env_nonempty("DSH_HOME").map(PathBuf::from).unwrap_or_else(|| home_dir().join(".dsh"))
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/home/sx"))
}

fn env_nonempty(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn n_i64(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f as i64)).or_else(|| x.as_str().and_then(|s| s.parse().ok())))
}

fn n_f64(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(|x| x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok())))
}

fn s_opt(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty())
}

fn b_opt(v: &Value, key: &str) -> Option<bool> {
    v.get(key).and_then(|x| x.as_bool())
}

fn parse_string_list(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|x| x.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

/// Parse a credentials YAML file, reading only the refs: section (flat KEY: value lines).
pub fn load_credentials_yaml(path: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(content) = std::fs::read_to_string(path) else { return out; };
    let mut in_refs = false;
    for raw in content.lines() {
        let first = raw.chars().next();
        if first.map(|c| c.is_ascii_alphabetic()).unwrap_or(false) {
            in_refs = raw.trim() == "refs:";
            continue;
        }
        if !in_refs { continue; }
        let trimmed = raw.trim();
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            let ok_key = !key.is_empty() && key.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
            if ok_key {
                let val = v.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() { out.insert(key.to_string(), val.to_string()); }
            }
        }
    }
    out
}

pub fn load_credentials_for(paths: &Paths) -> HashMap<String, String> { load_credentials(paths) }

fn load_credentials(paths: &Paths) -> HashMap<String, String> {
    let mut creds = load_credentials_yaml(&paths.credentials_path);
    if let Ok(text) = std::fs::read_to_string(&paths.extra_credentials_path) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(refs) = v.get("refs").and_then(|r| r.as_object()) {
                for (k, val) in refs {
                    if let Some(s) = val.as_str() { creds.insert(k.clone(), s.to_string()); }
                }
            }
        }
    }
    creds
}

fn parse_login(v: &Value) -> (Option<LoginCfg>, bool) {
    let Some(login) = v.get("login") else { return (None, false); };
    let kind = login.get("kind").and_then(|k| k.as_str()).unwrap_or("").to_string();
    let enabled = !kind.is_empty() && kind != "none";
    (
        Some(LoginCfg {
            kind,
            email: s_opt(login, "email"),
            email_ref: s_opt(login, "emailRef"),
        }),
        enabled,
    )
}

fn parse_member(v: &Value, creds: &HashMap<String, String>) -> MemberCfg {
    let id = s_opt(v, "id").unwrap_or_default();
    let key_ref = s_opt(v, "keyRef");
    let key = key_ref.as_ref().and_then(|r| creds.get(r).cloned());
    let headers = v
        .get("headers")
        .and_then(|h| h.as_object())
        .map(|o| o.iter().filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string()))).collect())
        .unwrap_or_default();
    let input = v.get("input").and_then(|x| x.as_array()).map(|a| {
        a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect::<Vec<_>>()
    });
    let (login, login_enabled) = parse_login(v);
    MemberCfg {
        id,
        label: s_opt(v, "label"),
        base_url: s_opt(v, "baseURL"),
        model: s_opt(v, "model"),
        key_ref,
        key,
        max_concurrent: n_i64(v, "maxConcurrent"),
        aa_score: n_f64(v, "aaScore"),
        context_window: n_i64(v, "contextWindow"),
        reasoning_effort: s_opt(v, "reasoningEffort"),
        reasoning_param: s_opt(v, "reasoningParam"),
        drop_body: parse_string_list(v, "dropBody"),
        extra_body: v.get("extraBody").cloned().filter(|x| x.is_object()),
        headers,
        reject_tool_history: b_opt(v, "rejectToolHistory").unwrap_or(false),
        usage_only: b_opt(v, "usageOnly").unwrap_or(false),
        max_tokens: n_i64(v, "maxTokens"),
        input,
        omit_auth: b_opt(v, "omitAuth").unwrap_or(false),
        no_auth: b_opt(v, "noAuth").unwrap_or(false),
        unlock_at: s_opt(v, "unlockAt").and_then(|s| parse_js_date(&s)),
        usage_kind: s_opt(v, "usageKind"),
        usage_url: s_opt(v, "usageUrl"),
        workspace_id: s_opt(v, "workspaceId"),
        browser_port: n_i64(v, "browserPort").map(|p| p as u16),
        login,
        login_enabled,
    }
}

fn parse_quarantine(raw: Option<&Value>) -> Vec<QuarantineEntry> {
    let Some(arr) = raw.and_then(|q| q.as_array()) else { return Vec::new(); };
    let mut out = Vec::new();
    for row in arr {
        let (id, reason) = match row {
            Value::String(s) => (s.trim().to_string(), None),
            Value::Object(_) => (
                row.get("id").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
                row.get("reason").and_then(|x| x.as_str()).map(|s| s.to_string()),
            ),
            _ => continue,
        };
        if !id.is_empty() { out.push(QuarantineEntry { id, reason }); }
    }
    out
}

fn merge_extra(base: &mut Value, extra: &Value) {
    if let Some(extra_pools) = extra.get("pools").and_then(|p| p.as_object()) {
        if !base.get("pools").map(|p| p.is_object()).unwrap_or(false) {
            base["pools"] = Value::Object(serde_json::Map::new());
        }
        let base_pools = base["pools"].as_object_mut().unwrap();
        for (id, pool) in extra_pools {
            base_pools.insert(id.clone(), pool.clone());
        }
    }
    if let Some(extra_models) = extra.get("models").and_then(|m| m.as_array()) {
        if !base.get("models").map(|m| m.is_array()).unwrap_or(false) {
            base["models"] = Value::Array(Vec::new());
        }
        let base_models = base["models"].as_array_mut().unwrap();
        for em in extra_models {
            let id = em.get("id").and_then(|x| x.as_str()).unwrap_or("");
            if let Some(existing) = base_models.iter_mut().find(|m| m.get("id").and_then(|x| x.as_str()) == Some(id)) {
                if let (Some(dst), Some(src)) = (existing.as_object_mut(), em.as_object()) {
                    for (k, v) in src { dst.insert(k.clone(), v.clone()); }
                }
            } else {
                base_models.push(em.clone());
            }
        }
    }
}

fn build_cfg(config: &Value, paths: &Paths, creds: &HashMap<String, String>) -> Cfg {
    let quarantine = config.get("quarantine");
    let quarantine_models = parse_quarantine(quarantine.and_then(|q| q.get("models")));
    let quarantine_members = parse_quarantine(quarantine.and_then(|q| q.get("members")));
    let q_model_ids: Vec<&str> = quarantine_models.iter().map(|e| e.id.as_str()).collect();
    let q_member_ids: Vec<&str> = quarantine_members.iter().map(|e| e.id.as_str()).collect();

    let mut pools = Vec::new();
    if let Some(pool_map) = config.get("pools").and_then(|p| p.as_object()) {
        for (pool_id, pool_val) in pool_map {
            let mut members = Vec::new();
            if let Some(arr) = pool_val.get("members").and_then(|m| m.as_array()) {
                for mv in arr {
                    let mc = parse_member(mv, creds);
                    let quarantined = q_member_ids.iter().any(|id| *id == mc.id)
                        || mc.model.as_deref().map(|m| q_model_ids.iter().any(|id| *id == m)).unwrap_or(false);
                    if quarantined { continue; }
                    members.push(mc);
                }
            }
            pools.push(PoolCfg {
                id: pool_id.clone(),
                label: s_opt(pool_val, "label"),
                max_concurrent: n_i64(pool_val, "maxConcurrent"),
                members,
            });
        }
    }
    let mut models = Vec::new();
    if let Some(arr) = config.get("models").and_then(|m| m.as_array()) {
        for mv in arr {
            let id = s_opt(mv, "id").unwrap_or_default();
            models.push(ModelCfg {
                id,
                name: s_opt(mv, "name"),
                pools: parse_string_list(mv, "pools"),
                sticky: b_opt(mv, "sticky").unwrap_or(true),
                fixed_session: b_opt(mv, "fixedSession").unwrap_or(false),
                priority: b_opt(mv, "priority").unwrap_or(false),
                max_concurrent: n_i64(mv, "maxConcurrent"),
                context_window: n_i64(mv, "contextWindow"),
                max_tokens: n_i64(mv, "maxTokens"),
                force_reasoning_effort: s_opt(mv, "forceReasoningEffort"),
            });
        }
    }
    let image_shrink = if config.get("imageShrink").and_then(|i| i.get("enabled")).and_then(|e| e.as_bool()) == Some(false) {
        None
    } else {
        let mut opts = ImageShrinkOptions::default();
        if let Some(s) = config.get("imageShrink") {
            if let Some(v) = n_i64(s, "maxTotalBase64Bytes") { opts.max_total_base64_bytes = v.max(0) as usize; }
            if let Some(v) = n_i64(s, "maxDimension") { opts.max_dimension = v.max(1) as u32; }
            if let Some(v) = n_i64(s, "maxPixels") { opts.max_pixels = v.max(1) as u64; }
            if let Some(v) = n_i64(s, "maxInputPixels") { opts.max_input_pixels = v.max(1) as u64; }
            if let Some(v) = n_i64(s, "minDimension") { opts.min_dimension = v.max(1) as u32; }
            if let Some(v) = n_i64(s, "minTargetBytes") { opts.min_target_bytes = v.max(0) as usize; }
            if let Some(v) = n_i64(s, "cacheEntries") { opts.cache_entries = v.max(0) as usize; }
            if let Some(q) = s.get("qualities").and_then(|q| q.as_array()) {
                let quals: Vec<u8> = q.iter().filter_map(|x| x.as_u64().map(|n| n.min(100) as u8)).collect();
                if !quals.is_empty() { opts.qualities = quals; }
            }
        }
        Some(opts)
    };
    let login_retry_ms = n_i64(config, "loginRetryMs").unwrap_or(1_800_000).max(60_000);
    let login_check_ms = n_i64(config, "loginCheckMs").unwrap_or(3_600_000).max(60_000);
    Cfg {
        host: s_opt(config, "host").unwrap_or_else(|| "127.0.0.1".to_string()),
        port: n_i64(config, "port").unwrap_or(10003).clamp(1, 65535) as u16,
        cooldown_ms: n_i64(config, "cooldownMs").unwrap_or(60_000),
        probe_interval_ms: n_i64(config, "probeIntervalMs").unwrap_or(3_600_000),
        probe_enabled: b_opt(config, "probe").unwrap_or(true),
        usage_enabled: b_opt(config, "usage").unwrap_or(true),
        usage_poll_ms: n_i64(config, "usagePollMs").unwrap_or(300_000).max(60_000),
        browser_cdp_port: n_i64(config, "browserCdpPort").unwrap_or(9222) as u16,
        login_retry_ms,
        login_check_ms,
        login_check_enabled: b_opt(config, "loginCheck").unwrap_or(true),
        login_failure_cooldown_ms: login_retry_ms.max(login_check_ms),
        wait_ms: n_i64(config, "waitMs").unwrap_or(25_000).clamp(0, 600_000),
        request_timeout_ms: n_i64(config, "requestTimeoutMs").unwrap_or(600_000).max(0),
        stream_request_timeout_ms: n_i64(config, "streamRequestTimeoutMs").unwrap_or(120_000).max(0),
        timeout_cool_ms: n_i64(config, "timeoutCooldownMs").unwrap_or(30_000).max(0),
        timeout_cool_max_ms: n_i64(config, "timeoutCooldownMaxMs").unwrap_or(5 * 60_000).max(0),
        timeout_hard_strikes: n_i64(config, "timeoutHardStrikes").unwrap_or(10).max(1),
        timeout_hard_cool_ms: n_i64(config, "timeoutHardCooldownMs").unwrap_or(24 * 3_600_000).max(0),
        abort_slow_ms: n_i64(config, "abortSlowMs").unwrap_or(120_000).max(1),
        slow_log_ms: n_i64(config, "slowLogMs").unwrap_or(60_000).max(0),
        tpm_retry_delay_ms: n_i64(config, "tpmRetryDelayMs").unwrap_or(1_000).max(0),
        tpm_max_retries: n_i64(config, "tpmMaxRetries").unwrap_or(5).max(0),
        retry_delay_ms: n_i64(config, "retryDelayMs").unwrap_or(5_000).max(0),
        retry_max: n_i64(config, "retryMax").unwrap_or(5).clamp(0, 20),
        pin_keep_cool_ms: n_i64(config, "pinKeepCoolMs").unwrap_or(5 * 60_000),
        pins_save_debounce_ms: n_i64(config, "pinsSaveDebounceMs").unwrap_or(3000).max(0),
        state_save_debounce_ms: n_i64(config, "stateSaveDebounceMs").unwrap_or(500).max(0),
        repin_borrow_threshold: n_i64(config, "repinBorrowThreshold").unwrap_or(2).max(2),
        desktop_notify: b_opt(config, "desktopNotify").unwrap_or(true),
        notify_command: s_opt(config, "notifyCommand"),
        agy_bin: s_opt(config, "agyBin").unwrap_or_else(|| home_dir().join(".local/bin/agy").display().to_string()),
        image_shrink,
        quarantine_models,
        quarantine_members,
        pools,
        models,
    }
}

/// Load the router config (with extra pool/model merge) and resolve all file paths.
pub fn load_config(config_arg: Option<&str>, extra_arg: Option<&str>) -> Result<(Cfg, Paths), String> {
    let home = home_dir();
    let dsh = dsh_home();
    let config_path = env_nonempty("AUTO_ROUTER_CONFIG")
        .or_else(|| config_arg.map(|s| s.to_string()))
        .map(PathBuf::from)
        .unwrap_or_else(|| dsh.join("bin/auto-router.json"));
    let config_text = std::fs::read_to_string(&config_path)
        .map_err(|e| format!("cannot read config {}: {e}", config_path.display()))?;
    let mut config: Value = serde_json::from_str(&config_text)
        .map_err(|e| format!("invalid config {}: {e}", config_path.display()))?;
    let config_dir = config_path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| dsh.clone());
    let extra_path = env_nonempty("AUTO_ROUTER_EXTRA")
        .or_else(|| extra_arg.map(|s| s.to_string()))
        .map(PathBuf::from)
        .unwrap_or_else(|| config_dir.join("auto-router.pools.json"));
    if extra_path.exists() {
        match std::fs::read_to_string(&extra_path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            Some(extra) => merge_extra(&mut config, &extra),
            None => println!("[auto-router] extra config ignored: invalid JSON ({})", extra_path.display()),
        }
    }
    let extra_credentials_path = env_nonempty("AUTO_ROUTER_EXTRA_CREDENTIALS")
        .map(PathBuf::from)
        .unwrap_or_else(|| config_dir.join("..").join("api-pool").join("credentials.json"));
    let credentials_path = s_opt(&config, "credentials")
        .map(PathBuf::from)
        .unwrap_or_else(|| dsh.join(".credentials.yaml"));
    let paths = Paths {
        config_path,
        extra_path,
        credentials_path,
        extra_credentials_path,
        usage_ledger: env_nonempty("AUTO_ROUTER_USAGE_LEDGER")
            .or_else(|| s_opt(&config, "usageLedgerPath"))
            .map(PathBuf::from)
            .unwrap_or_else(|| dsh.join("auto-router-usage.json")),
        state_path: env_nonempty("AUTO_ROUTER_STATE")
            .or_else(|| s_opt(&config, "statePath"))
            .map(PathBuf::from)
            .unwrap_or_else(|| dsh.join("api-pool/router-state.json")),
        pins_path: env_nonempty("AUTO_ROUTER_PINS")
            .or_else(|| s_opt(&config, "pinsPath"))
            .map(PathBuf::from)
            .unwrap_or_else(|| dsh.join("api-pool/pins.json")),
        login_script: env_nonempty("AUTO_ROUTER_LOGIN_SCRIPT")
            .or_else(|| s_opt(&config, "loginScript"))
            .map(PathBuf::from)
            .unwrap_or_else(|| dsh.join("bin/dsh-login.mjs")),
        agy_bin: s_opt(&config, "agyBin").unwrap_or_else(|| home.join(".local/bin/agy").display().to_string()),
        node_bin: env_nonempty("AUTO_ROUTER_NODE").unwrap_or_else(|| "node".to_string()),
        notify_cmd: env_nonempty("AUTO_ROUTER_NOTIFY_CMD")
            .or_else(|| s_opt(&config, "notifyCommand"))
            .unwrap_or_else(|| home.join(".local/bin/pstool-desktop").display().to_string()),
    };
    let creds = load_credentials(&paths);
    let cfg = build_cfg(&config, &paths, &creds);
    Ok((cfg, paths))
}
