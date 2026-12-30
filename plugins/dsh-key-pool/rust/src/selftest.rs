//! Deterministic self-tests (--selftest), ported subset of auto-router.mjs selftest.

use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine::{Router, State};
use crate::image::ImageShrinker;
use crate::text::*;
use crate::usage::{normalize_usage, UsageLedger, UsageTap};
use crate::usage::NormalizedUsage;

fn assert_ok(cond: bool, msg: &str) -> bool {
    if cond { println!("ok {msg}"); true } else { eprintln!("FAIL {msg}"); false }
}

pub async fn run(router: Arc<Router>) -> bool {
    let mut all = true;
    let mut a = |cond: bool, msg: &str| { if !assert_ok(cond, msg) { all = false; } };

    // config / snapshot
    {
        let st = router.state.lock().unwrap();
        a(!st.pools.is_empty(), "config 至少有一个池");
        a(!st.models.is_empty(), "config 至少有一个模型");
        for q in &st.quarantine_models {
            a(!st.all_members().any(|m| m.cfg.model.as_deref() == Some(q.id.as_str())), "隔离模型不进入任何转发池");
        }
        for q in &st.quarantine_members {
            a(st.find_member(&q.id).is_none(), "隔离成员不进入转发池");
        }
    }
    let snap = router.snapshot(now_ms());
    for k in ["at", "quarantine", "probeInMs", "usageInMs", "usageSummary", "loginCheckInMs", "nextLoginCheckAt", "checkingAll", "pools", "models"] {
        a(snap.get(k).is_some(), &format!("snapshot 含 {k}"));
    }
    a(snap.pointer("/quarantine/models").map(|v| v.is_array()).unwrap_or(false), "状态快照暴露隔离清单");
    a(router.accounts_snapshot(now_ms()).get("accounts").map(|v| v.is_array()).unwrap_or(false), "accountsSnapshot renders");

    // classification
    a(is_quota_exhausted(402, ""), "402 是额度耗尽");
    a(is_quota_exhausted(429, "{\"error\":{\"message\":\"usage limit reached (monthly)\"}}"), "429 月额度耗尽");
    a(!is_quota_exhausted(429, "{\"error\":{\"message\":\"tpm exhausted\"}}"), "429 per-minute tpm 不算额度耗尽");
    a(is_tpm_exhausted(429, "{\"error\":{\"type\":\"quota_exceeded_error\",\"code\":8,\"message\":\"tpm exhausted\"}}"), "SenseNova tpm 桶识别");
    a(is_tpm_exhausted(429, "{\"error\":{\"code\":\"EndpointTPMExceeded\"}}"), "EndpointTPMExceeded 识别");
    a(!is_tpm_exhausted(402, "tpm"), "402 不是 tpm");
    a(parse_duration_ms("resets in 3d 23h") == Some((3 * 86_400_000) + (23 * 3_600_000)), "parseDurationMs 3d 23h");
    a(reset_at_from("{\"reset_at\": 1767225600}", 1_767_000_000_000) == Some(1767225600 * 1000 - 1_767_000_000_000), "reset_at unix 秒解析");
    a(reset_at_from("{\"retryDelay\":\"57213s\"}", 0) == Some(57_213_000), "Google retryDelay 解析");
    a(reset_at_from("quota resets in 3h", 0) == Some(3 * 3_600_000), "resets in 3h 解析");
    let usage_fixture = json!({"windows": [{"key": "weekly", "label": "本周", "resetsAt": "2026-12-28T00:00:00.000Z", "status": "rate-limited"}]});
    let now = chrono::DateTime::parse_from_rfc3339("2026-12-26T00:00:00Z").unwrap().timestamp_millis();
    a(usage_reset_hint(Some(&usage_fixture), "weekly quota exceeded", now) == Some(2 * 86_400_000), "usageResetHint 按周窗口挑重置时间");
    a(should_switch(400, "{\"error\":{\"message\":\"inference request is invalid\"}}"), "SenseNova 模糊 400 触发切号重试");
    a(should_switch(400, "{\"message\":\"Inappropriate input/output rejected for security reasons\"}"), "上游内容审核 400 触发切号重试");
    a(!should_switch(400, "{\"error\":{\"message\":\"temperature must be between 0 and 2\"}}"), "普通参数 400 不切号直接透传");
    a(should_switch(403, "<!DOCTYPE html> Access denied"), "Cloudflare 403 HTML 触发切号");
    a(!should_switch(200, ""), "200 不切号");
    let key_body = json!({"messages": [{"role": "user", "content": "hello"}]});
    a(session_key(&key_body, Some("sess-1")) == Some(hash_session_str("hdr:sess-1")), "sessionKey 优先显式头");
    let ov_body = json!({"messages": [{"role": "user", "content": "<openviking-context>xx</openviking-context>real"}]});
    a(session_key(&ov_body, None) == Some(hash_session_str("real")), "sessionKey 剥离注入壳");
    let ov_parts = json!({"messages": [
        {"role": "user", "content": [{"type": "text", "text": "<openviking-context source=\"session-start\">profile</openviking-context>"}]},
        {"role": "user", "content": [{"type": "text", "text": "real one"}]},
    ]});
    a(session_key(&ov_parts, None) == Some(hash_session_str("real one")), "sessionKey 数组 content 剥注入壳后取真实 user 文本");
    let ov_parts2 = json!({"messages": [
        {"role": "user", "content": [{"type": "text", "text": "<openviking-context source=\"session-start\">profile</openviking-context>"}]},
        {"role": "user", "content": [{"type": "text", "text": "real two"}]},
    ]});
    a(session_key(&ov_parts, None) != session_key(&ov_parts2, None), "相同注入壳、不同真实消息得到不同 sid");
    let ov_only = json!({"messages": [{"role": "user", "content": [{"type": "text", "text": "<openviking-context>same</openviking-context>"}]}]});
    a(session_key(&ov_only, None).is_none(), "只有注入壳的请求不返回全局碰撞 sid");
    a(is_first_turn_body(&key_body), "首轮判定");
    a(!request_has_tool_history(&key_body), "无工具历史");
    a(request_has_tool_history(&json!({"messages": [{"role": "tool", "content": "x"}]})), "工具历史识别");
    let dirty = json!({"messages": [{"role": "user", "content": [{"type": "text", "text": "a\u{0000}b\u{0000}c"}]}]});
    let (clean, nuls) = sanitize_request_body(&dirty);
    a(nuls == 2 && clean["messages"][0]["content"][0]["text"] == "abc", "请求清洗移除 NUL 并计数");
    a(request_media_modalities(&json!({"messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {}}]}]})) == vec!["audio"], "音频模态识别");
    a(member_supports_media(Some(&vec!["text".to_string(), "audio".to_string()]), &["audio"]), "成员支持媒体模态");
    a(!member_supports_media(None, &["audio"]), "未声明 input 不支持音视频");
    let cg = crate::quota::usage_from_chatgpt(&json!({
        "plan_type": "prolite",
        "rate_limit": {
            "primary_window": {"used_percent": 1, "limit_window_seconds": 604800, "reset_at": 1799218551},
            "secondary_window": null
        },
        "credits": {"has_credits": false, "balance": "0"}
    }), 0);
    a(cg["status"] == json!("ok") && cg["plan"] == json!("prolite"), "chatgpt usage 解析套餐");
    a(cg.pointer("/windows/0/label").and_then(|v| v.as_str()) == Some("7 天"), "chatgpt usage 窗口按秒数命名");
    a(cg.pointer("/windows/0/usedPct").and_then(|v| v.as_f64()) == Some(1.0), "chatgpt usage 已用百分比");
    a(cg.pointer("/windows/0/resetsAt").and_then(|v| v.as_i64()) == Some(1799218551), "chatgpt usage 重置时间");
    a(cg["balance"].is_null(), "chatgpt usage 无 credits 不伪造余额");

    // usage normalization & tap
    let nu = normalize_usage(&json!({"prompt_tokens": 1000, "completion_tokens": 200, "prompt_tokens_details": {"cached_tokens": 600}})).unwrap();
    a(nu.input == 1000 && nu.output == 200 && nu.cache_read == 600 && nu.total == 1200 && nu.cache_reported, "normalizeUsage OpenAI 口径");
    let nua = normalize_usage(&json!({"input_tokens": 100, "output_tokens": 50, "cache_read_input_tokens": 300, "cache_creation_input_tokens": 20})).unwrap();
    a(nua.input == 420 && nua.output == 50 && nua.cache_read == 300 && nua.cache_write == 20 && nua.total == 470, "normalizeUsage Anthropic 口径");
    let nut = normalize_usage(&json!({"total_tokens": 55})).unwrap();
    a(nut.total == 55 && nut.input == 0, "normalizeUsage total-only");
    a(normalize_usage(&json!({"prompt_tokens": 10, "completion_tokens": 2})).unwrap().cache_reported == false, "normalizeUsage 无缓存字段");
    let mut tap = UsageTap::new("text/event-stream");
    tap.push(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n");
    tap.push(b"data: [DONE]\n\n");
    let used = tap.finish().unwrap();
    a(used.input == 10 && used.output == 5 && used.total == 15, "SSE usage tap 提取 usage");
    let mut tap2 = UsageTap::new("application/json");
    tap2.push(b"{\"usage\":{\"input_tokens\":7,\"output_tokens\":3}}");
    a(tap2.finish().map(|u| u.total == 10).unwrap_or(false), "JSON usage tap");

    // ledger
    let tmp = std::env::temp_dir().join(format!("keypool-selftest-ledger-{}.json", std::process::id()));
    let ledger = UsageLedger::new(Some(tmp.clone()));
    let nowm = now_ms();
    ledger.record_usage(&NormalizedUsage { input: 100, output: 50, cache_read: 40, cache_write: 0, total: 150, cache_reported: true }, nowm, &json!({"poolId": "p", "memberId": "m", "model": "auto", "firstTurn": true}));
    ledger.record_request(&json!({"firstTurn": true, "failed": false, "keySwitched": false, "modelSwitched": false}), nowm);
    ledger.record_upstream_attempt(&json!({"failed": true, "status": 429, "poolId": "p", "memberId": "m", "model": "auto"}), nowm);
    ledger.record_switch(&json!({"poolId": "p", "memberId": "m", "model": "auto"}), nowm);
    let sum = ledger.summary(nowm);
    a(sum["hour"] == json!(150) && sum["today"] == json!(150) && sum["unit"] == json!("tokens"), "ledger summary 本小时/本日");
    a(sum.pointer("/metrics/hour/requests").and_then(|v| v.as_u64()) == Some(1), "ledger metrics requests");
    a(sum.pointer("/metrics/hour/upstreamFailures").and_then(|v| v.as_i64()) == Some(1), "ledger upstreamFailures");
    a(sum.pointer("/metrics/hour/cacheHitRate").and_then(|v| v.as_f64()) == Some(0.4), "ledger cacheHitRate");
    a(sum.pointer("/metrics/hour/byMember/m/attempts").and_then(|v| v.as_i64()) == Some(1), "ledger byMember 明细");
    a(sum["daily"].as_array().map(|a| a.len() == 30).unwrap_or(false), "ledger daily 30 天");
    ledger.flush();
    let reloaded = UsageLedger::new(Some(tmp.clone()));
    let sum2 = reloaded.summary(nowm);
    a(sum2["today"] == json!(150), "ledger flush 后可回读");
    let _ = std::fs::remove_file(&tmp);

    // image shrink
    {
        let tiny = json!({"messages": [{"role": "user", "content": [
            {"type": "text", "text": "hello"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "BBBB"}}
        ]}]});
        a(crate::image::image_payload_stats(&tiny) == (2, 8), "imagePayloadStats 统计 OpenAI/Anthropic 槽位");
        let mut noop_body = tiny.clone();
        let s = ImageShrinker::new(crate::image::ImageShrinkOptions { max_total_base64_bytes: 1024, ..Default::default() }, Box::new(|_| {}));
        let rep = s.shrink(&mut noop_body);
        a(rep.replaced == 0 && rep.before_base64_bytes == 8 && noop_body["messages"][0]["content"][1]["image_url"]["url"] == "data:image/png;base64,AAAA", "预算内图片原样不动");
        // deterministic noisy PNG over budget
        let mut seed: u64 = 123456789;
        let mut raw = Vec::with_capacity(640 * 480 * 3);
        for _ in 0..(640 * 480 * 3) {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345) & 0x7fffffff;
            raw.push((seed & 0xff) as u8);
        }
        let img = image::RgbImage::from_raw(640, 480, raw).unwrap();
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        use base64::Engine;
        let url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));
        let mut body = json!({"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}]}]});
        let s2 = ImageShrinker::new(crate::image::ImageShrinkOptions { max_total_base64_bytes: 60 * 1024, max_dimension: 512, max_pixels: 512 * 512, ..Default::default() }, Box::new(|_| {}));
        let rep2 = s2.shrink(&mut body);
        let (count, bytes) = crate::image::image_payload_stats(&body);
        a(rep2.replaced == 1 && count == 1 && bytes <= 60 * 1024, "超预算图片重编码落在预算内");
    }

    // engine helpers
    {
        let st = router.state.lock().unwrap();
        if let Some(m) = st.all_members().next().cloned() {
            a(!State::should_force_probe(&m, now_ms(), false), "默认探活不放行冷却成员");
        }
    }
    all
}
