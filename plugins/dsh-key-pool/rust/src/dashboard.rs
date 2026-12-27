//! Dashboard HTML (GET /) ported from auto-router.mjs.

use chrono::{Datelike, Local, TimeZone, Timelike};
use serde_json::Value;

pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

fn clock_of(iso: &str) -> String {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(iso) {
        let local = dt.with_timezone(&Local);
        return format!("{}/{} {:02}:{:02}", local.month(), local.day(), local.hour(), local.minute());
    }
    String::new()
}

fn bar_tone(rem: Option<f64>) -> &'static str {
    match rem {
        None => "#6272a4",
        Some(r) if r <= 10.0 => "#ff5555",
        Some(r) if r <= 30.0 => "#f1fa8c",
        Some(_) => "#50fa7b",
    }
}

fn fmt_amount(n: f64) -> String {
    let abs = n.abs();
    if abs >= 1000.0 { format!("{:.0}", n) }
    else if abs >= 1.0 { format!("{:.2}", n) }
    else { format!("{:.4}", n) }
}

/// Server-side quota cell (parity helper / tests).
pub fn usage_html(m: &Value) -> String {
    let Some(u) = m.get("usage").filter(|u| !u.is_null()) else { return "<span class=\"mute\">—</span>".to_string(); };
    let status = u.get("status").and_then(|s| s.as_str()).unwrap_or("");
    if status != "ok" {
        let msg = u.get("message").and_then(|s| s.as_str()).map(|s| s.to_string()).unwrap_or_else(|| if status == "unavailable" { "不可用".to_string() } else { "读取失败".to_string() });
        return format!("<span class=\"warn\">{}</span>", esc(&msg));
    }
    let mut rows = Vec::new();
    if let Some(windows) = u.get("windows").and_then(|w| w.as_array()) {
        for w in windows {
            let used = w.get("usedPct").and_then(|v| v.as_f64());
            let rem = used.map(|u| (100.0 - u).max(0.0));
            let label = esc(w.get("label").and_then(|l| l.as_str()).unwrap_or(""));
            let amount = match (w.get("remaining").and_then(|v| v.as_f64()), w.get("limit").and_then(|v| v.as_f64())) {
                (Some(r), Some(l)) => format!(" <span class=\"mute\">{} / {}</span>", fmt_amount(r), fmt_amount(l)),
                _ => String::new(),
            };
            let pct = rem.map(|r| format!("{}%", r.round())).unwrap_or_else(|| "?".to_string());
            let reset = w.get("resetsAt").and_then(|r| r.as_str()).map(|r| format!(" <span class=\"mute\">{}</span>", esc(&clock_of(r)))).unwrap_or_default();
            rows.push(format!(
                "<div style=\"white-space:nowrap\">{} <span class=\"bar\"><i style=\"width:{}%;background:{}\"></i></span> {} {}{}</div>",
                label, rem.unwrap_or(0.0), bar_tone(rem), pct, amount, reset
            ));
        }
    }
    if let Some(b) = u.get("balance").filter(|b| !b.is_null()) {
        let currency = b.get("currency").and_then(|c| c.as_str()).unwrap_or("");
        let amount = b.get("amount").and_then(|a| a.as_f64()).unwrap_or(0.0);
        let text = if currency == "USD" { format!("{}{}", "$", amount) } else { format!("{amount} {currency}") };
        rows.push(format!("<div class=\"mute\">余额 {}</div>", esc(&text)));
    }
    rows.join("")
}

pub const PAGE: &str = r###"<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>Auto Router</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#1e1f29;--panel:#282a36;--fg:#f8f8f2;--dim:#6272a4;--cyan:#8be9fd;--green:#50fa7b;--yellow:#f1fa8c;--red:#ff5555;--purple:#bd93f9}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Noto Sans CJK SC",sans-serif}
header{padding:16px 24px;border-bottom:1px solid #44475a;display:flex;gap:16px;align-items:baseline}
h1{font-size:16px;margin:0;font-weight:600}small{color:var(--dim)}
main{padding:16px 24px;display:grid;gap:16px}
.pool{background:var(--panel);border:1px solid #44475a;border-radius:10px;overflow:hidden}
.pool h2{margin:0;padding:10px 16px;font-size:13px;font-weight:600;background:#21222c;display:flex;justify-content:space-between}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px 16px;border-top:1px solid #44475a;font-size:13px}
th{color:var(--dim);font-weight:500}
.bar{height:6px;background:#44475a;border-radius:3px;width:80px;display:inline-block;vertical-align:middle;overflow:hidden}
.bar i{display:block;height:100%;background:var(--cyan)}
.ok{color:var(--green)}.warn{color:var(--yellow)}.bad{color:var(--red)}.mute{color:var(--dim)}
code{color:var(--purple)}
</style></head><body>
<header><h1>Auto Router</h1><small id="meta">…</small></header>
<main id="app"></main>
<script>
const fmt = ms => { if (!ms) return '—'; const s=Math.round(ms/1000); return s<60? s+'s' : s<3600? Math.round(s/60)+'m' : s<86400? Math.round(s/3600)+'h' : Math.round(s/86400)+'d' }
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const fmtAmount = n => { if (!isFinite(n)) return '?'; const a=Math.abs(n); return a>=1000? Math.round(n).toLocaleString('en-US') : a>=1? n.toFixed(2) : n.toFixed(4) }
const clockOf = iso => { const d = new Date(iso); if (isNaN(d.getTime())) return ''; const p = n => String(n).padStart(2,'0'); return (d.getMonth()+1)+'/'+d.getDate()+' '+p(d.getHours())+':'+p(d.getMinutes()) }
const barTone = r => r == null ? '#6272a4' : r <= 10 ? '#ff5555' : r <= 30 ? '#f1fa8c' : '#50fa7b'
function usageHtml(m) {
  const u = m.usage
  if (!u) return '<span class="mute">—</span>'
  if (u.status !== 'ok') return '<span class="warn">' + esc(u.message || (u.status === 'unavailable' ? '不可用' : '读取失败')) + '</span>'
  const rows = (u.windows || []).map(w => {
    const rem = w.usedPct == null ? null : Math.max(0, 100 - w.usedPct)
    const amount = w.remaining != null && w.limit != null ? ' <span class="mute">' + fmtAmount(w.remaining) + '/' + fmtAmount(w.limit) + '</span>' : ''
    return '<div style="white-space:nowrap">' + esc(w.label) + ' <span class="bar"><i style="width:' + (rem || 0) + '%;background:' + barTone(rem) + '"></i></span> '
      + (rem == null ? '?' : Math.round(rem) + '%') + amount
      + (w.resetsAt ? ' <span class="mute">' + esc(clockOf(w.resetsAt)) + '</span>' : '') + '</div>'
  })
  if (u.balance) rows.push('<div class="mute">余额 ' + esc(u.balance.currency === 'USD' ? String.fromCharCode(36) + u.balance.amount : u.balance.amount + ' ' + u.balance.currency) + '</div>')
  return rows.join('')
}
async function tick(){
  const r = await fetch('/status'); const d = await r.json()
    const usageAt = d.pools.flatMap(p => p.members).map(m => m.usage && m.usage.at).filter(Boolean).sort().pop()
    document.getElementById('meta').textContent = '更新 ' + new Date().toLocaleTimeString('zh-CN')
    + ' · 下次探活 ' + fmt(d.probeInMs)
    + (usageAt ? ' · 额度更新 ' + new Date(usageAt).toLocaleTimeString('zh-CN') : '')
  document.getElementById('app').innerHTML = d.pools.map(p => {
    const rows = p.members.map(m => {
      const cooling = m.cooldownMs > 0
      const pct = Math.min(100, Math.round(m.inflight / m.maxConcurrent * 100))
      const state = m.usageOnly ? '<span class="mute">外部套餐</span>'
        : !m.keyLoaded ? '<span class="bad">未读到 key</span>'
        : cooling ? '<span class="warn">冷却 ' + fmt(m.cooldownMs) + '</span>'
        : '<span class="ok">可用</span>'
      return '<tr><td><code>' + m.id + '</code><br><small class="mute">' + (m.label||'') + '</small></td>'
        + (m.usageOnly ? '<td class="mute">—</td>' : '<td><span class="bar"><i style="width:' + pct + '%"></i></span> ' + m.inflight + '/' + m.maxConcurrent + '</td>')
        + '<td>' + state + '</td>'
        + '<td>' + (m.usageOnly ? '—' : m.served) + '</td>'
        + '<td class="mute">' + (!m.usageOnly && m.lastOkAt ? new Date(m.lastOkAt).toLocaleTimeString('zh-CN') : '—') + '</td>'
        + '<td class="mute">' + usageHtml(m) + '</td>'
        + '<td class="mute" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + (m.lastError||'') + '">' + (m.lastError || '') + '</td></tr>'
    }).join('')
    return '<section class="pool"><h2><span>' + p.label + '</span><span class="mute">'
      + (p.usageOnly ? '只读额度' : p.inflight + ' / ' + (p.maxConcurrent ?? '∞') + ' 并发') + '</span></h2>'
      + '<table><thead><tr><th>账号</th><th>并发</th><th>状态</th><th>请求数</th><th>最近成功</th><th>额度 / 余额</th><th>最近错误</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>'
  }).join('')
}
tick(); setInterval(tick, 3000)
</script></body></html>"###;

pub fn _local_time_helpers_unused(ms: i64) -> String {
    Local.timestamp_millis_opt(ms).single().map(|d| format!("{}-{:02}", d.month(), d.day())).unwrap_or_default()
}
