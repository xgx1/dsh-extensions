use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use url::Url;

use crate::models::{
    is_valid_epoch, TaskQuestion, TaskRecord, TaskTestDoc, TestDocOrigin, WorkspaceBrief,
    TEST_SKILLS,
};

/// Shared CSS for standalone HTML5 report pages (task reports and managed reports).
pub(crate) const REPORT_HTML_STYLE: &str = concat!(
    ":root{color-scheme:light dark;--bg:#fafafa;--fg:#1c1c1e;--secondary:#52525b;--code-bg:#f0f1f5;--card:#ffffff;--elevated:#f4f4f6;--accent:#6d28d9;--ok:#15803d;--warn:#b45309;--border:rgba(128,128,128,.25);--err-bg:#fff1f0;--err-border:#d70015;--err-fg:#8c0a12}",
    "@media(prefers-color-scheme:dark){:root{--bg:#282a36;--code-bg:#21222c;--card:#2d303e;--elevated:#343746;--fg:#f8f8f2;--secondary:#c5cde8;--accent:#bd93f9;--ok:#50fa7b;--warn:#ffb86c;--border:rgba(98,114,164,.32);--err-bg:#2d2028;--err-border:#ff6e6e;--err-fg:#ff6e6e}}",
    "body{margin:0;padding:28px;font:14px/1.65 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}",
    "main{max-width:860px;margin:0 auto}",
    "a{color:var(--accent);text-decoration:underline;text-underline-offset:2px}",
    "h1{font-size:22px;margin:0 0 16px;line-height:1.3}",
    "h2{font-size:16px;margin:24px 0 8px;padding-top:14px;border-top:1px solid var(--border)}",
    "h3{font-size:14px;margin:16px 0 6px}",
    "dl{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;font-size:12px;margin:0 0 12px;padding:10px 12px;background:var(--card);border:1px solid var(--border);border-radius:8px}",
    "dt{color:var(--secondary)}dd{margin:0;overflow-wrap:anywhere}",
    "code{font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code-bg);padding:1px 4px;border-radius:4px;overflow-wrap:anywhere}",
    "pre{background:var(--code-bg);border:1px solid var(--border);padding:12px;border-radius:6px;overflow-x:auto}pre code{background:none;padding:0}",
    "blockquote{margin:8px 0;padding:6px 12px;background:var(--card);border-left:3px solid var(--accent);color:var(--secondary)}",
    "table{border-collapse:collapse;margin:10px 0;width:100%}th{background:var(--elevated)}th,td{border:1px solid var(--border);padding:6px 10px;text-align:left}",
    "ul,ol{padding-left:22px;margin:8px 0}p{margin:8px 0}hr{border:0;border-top:1px solid var(--border);margin:16px 0}",
    ".time{font-size:11px;color:var(--secondary);margin:0 0 6px}",
    ".merge-error{margin:14px 0;padding:12px 14px;border-radius:8px;border:1px solid var(--err-border);background:var(--err-bg);color:var(--err-fg)}",
    ".merge-error h2{margin:0 0 6px;padding:0;border:0;font-size:14px;color:inherit}",
    ".merge-error p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}",
);

/// Escape all 5 HTML special characters (`&`, `<`, `>`, `"`, `'`), fixing M-13.
pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Format epoch milliseconds as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`).
/// Returns an empty string on any invalid or out-of-range timestamp without panicking.
pub fn format_iso_utc(epoch_ms: i64) -> String {
    if !is_valid_epoch(epoch_ms) {
        return String::new();
    }
    match DateTime::<Utc>::from_timestamp_millis(epoch_ms) {
        Some(dt) => dt.to_rfc3339_opts(SecondsFormat::Millis, true),
        None => String::new(),
    }
}

/// Format epoch milliseconds in China Standard Time (UTC+8, `YYYY-MM-DD HH:MM:SS`).
/// Returns an empty string on any invalid or out-of-range timestamp without panicking.
pub fn format_local_cn(epoch_ms: i64) -> String {
    if !is_valid_epoch(epoch_ms) {
        return String::new();
    }
    let Some(dt_utc) = DateTime::<Utc>::from_timestamp_millis(epoch_ms) else {
        return String::new();
    };
    let Some(naive_cn) = dt_utc
        .naive_utc()
        .checked_add_signed(TimeDelta::seconds(8 * 3600))
    else {
        return String::new();
    };
    naive_cn.format("%Y-%m-%d %H:%M:%S").to_string()
}

/// Collapse line breaks so untrusted titles/labels cannot inject new Markdown lines.
pub(crate) fn sanitize_heading(input: &str) -> String {
    input
        .split(['\r', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// CommonMark-safe inline code span that resists backtick and newline breakout.
pub(crate) fn md_inline_code(input: &str) -> String {
    let single_line = input.replace(['\r', '\n'], " ");
    let mut max_run = 0usize;
    let mut cur_run = 0usize;
    for ch in single_line.chars() {
        if ch == '`' {
            cur_run += 1;
            if cur_run > max_run {
                max_run = cur_run;
            }
        } else {
            cur_run = 0;
        }
    }
    let fence = "`".repeat(max_run + 1);
    let needs_pad = single_line.starts_with('`')
        || single_line.ends_with('`')
        || (single_line.starts_with(' ')
            && single_line.ends_with(' ')
            && single_line.chars().any(|c| c != ' '));
    if needs_pad {
        format!("{fence} {single_line} {fence}")
    } else {
        format!("{fence}{single_line}{fence}")
    }
}

/// Validate and normalize an `<a href>` URL: strictly allow `http://`, `https://`, and `mailto:`.
fn sanitize_href(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let scheme_ok = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:");
    if !scheme_ok {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    match parsed.scheme() {
        "http" | "https" if parsed.has_host() => Some(parsed.into()),
        "mailto" if !parsed.path().is_empty() => Some(parsed.into()),
        _ => None,
    }
}

fn sanitize_code_lang(info: &str) -> Option<&str> {
    let token = info.split_whitespace().next()?;
    if token.is_empty() || token.len() > 32 {
        return None;
    }
    if token
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Some(token)
    } else {
        None
    }
}

fn heading_tag(level: HeadingLevel) -> &'static str {
    match level {
        HeadingLevel::H1 => "h1",
        HeadingLevel::H2 => "h2",
        HeadingLevel::H3 => "h3",
        HeadingLevel::H4 => "h4",
        HeadingLevel::H5 => "h5",
        HeadingLevel::H6 => "h6",
    }
}

#[derive(Default)]
struct TableState {
    in_head: bool,
    body_open: bool,
}

/// Render Markdown to strictly whitelisted HTML (fixing C-6).
///
/// Allowed tags: `p`, `br`, `hr`, `h1..h6`, `ul`, `ol`, `li`, `blockquote`, `pre`, `code`,
/// `em`, `strong`, `del`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `a`, and disabled
/// `<input type="checkbox" disabled>`. All raw HTML/inline HTML is escaped as plain text,
/// links are restricted to `http://`, `https://`, and `mailto:` with `target="_blank"
/// rel="noopener noreferrer"`, and images degrade safely to `[alt]` plain text.
pub fn render_markdown_safe_html(md: &str) -> String {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS;
    let parser = Parser::new_ext(md, options);
    let mut out = String::with_capacity(md.len().saturating_mul(2));
    let mut link_stack: Vec<bool> = Vec::new();
    let mut table_stack: Vec<TableState> = Vec::new();
    let mut image_alt_stack: Vec<String> = Vec::new();

    for event in parser {
        if !image_alt_stack.is_empty() {
            match event {
                Event::Start(Tag::Image { .. }) => {
                    image_alt_stack.push(String::new());
                }
                Event::End(TagEnd::Image) => {
                    let alt = image_alt_stack.pop().unwrap_or_default();
                    let trimmed = alt.trim();
                    if let Some(parent) = image_alt_stack.last_mut() {
                        parent.push('[');
                        parent.push_str(trimmed);
                        parent.push(']');
                    } else {
                        out.push('[');
                        out.push_str(&escape_html(trimmed));
                        out.push(']');
                    }
                }
                Event::Text(t)
                | Event::Code(t)
                | Event::Html(t)
                | Event::InlineHtml(t)
                | Event::InlineMath(t)
                | Event::DisplayMath(t)
                | Event::FootnoteReference(t) => {
                    if let Some(buf) = image_alt_stack.last_mut() {
                        buf.push_str(&t);
                    }
                }
                Event::SoftBreak | Event::HardBreak => {
                    if let Some(buf) = image_alt_stack.last_mut() {
                        buf.push(' ');
                    }
                }
                _ => {}
            }
            continue;
        }

        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => out.push_str("<p>"),
                Tag::Heading { level, .. } => {
                    out.push('<');
                    out.push_str(heading_tag(level));
                    out.push('>');
                }
                Tag::BlockQuote(_) => out.push_str("<blockquote>"),
                Tag::CodeBlock(kind) => match kind {
                    CodeBlockKind::Fenced(lang) => {
                        if let Some(safe) = sanitize_code_lang(&lang) {
                            out.push_str("<pre><code class=\"language-");
                            out.push_str(safe);
                            out.push_str("\">");
                        } else {
                            out.push_str("<pre><code>");
                        }
                    }
                    CodeBlockKind::Indented => out.push_str("<pre><code>"),
                },
                Tag::HtmlBlock => out.push_str("<p>"),
                Tag::List(None) => out.push_str("<ul>"),
                Tag::List(Some(1)) => out.push_str("<ol>"),
                Tag::List(Some(start)) => {
                    out.push_str(&format!("<ol start=\"{start}\">"));
                }
                Tag::Item => out.push_str("<li>"),
                Tag::Table(_) => {
                    out.push_str("<table>");
                    table_stack.push(TableState::default());
                }
                Tag::TableHead => {
                    if let Some(ts) = table_stack.last_mut() {
                        ts.in_head = true;
                    }
                    out.push_str("<thead><tr>");
                }
                Tag::TableRow => {
                    if let Some(ts) = table_stack.last_mut()
                        && !ts.body_open
                    {
                        out.push_str("<tbody>");
                        ts.body_open = true;
                    }
                    out.push_str("<tr>");
                }
                Tag::TableCell => {
                    let in_head = table_stack.last().is_some_and(|ts| ts.in_head);
                    out.push_str(if in_head { "<th>" } else { "<td>" });
                }
                Tag::Emphasis => out.push_str("<em>"),
                Tag::Strong => out.push_str("<strong>"),
                Tag::Strikethrough => out.push_str("<del>"),
                Tag::Link { dest_url, title, .. } => {
                    if let Some(safe_url) = sanitize_href(&dest_url) {
                        out.push_str("<a href=\"");
                        out.push_str(&escape_html(&safe_url));
                        out.push('"');
                        if !title.is_empty() {
                            out.push_str(" title=\"");
                            out.push_str(&escape_html(&title));
                            out.push('"');
                        }
                        out.push_str(" target=\"_blank\" rel=\"noopener noreferrer\">");
                        link_stack.push(true);
                    } else {
                        link_stack.push(false);
                    }
                }
                Tag::Image { .. } => {
                    image_alt_stack.push(String::new());
                }
                _ => {}
            },
            Event::End(tag_end) => match tag_end {
                TagEnd::Paragraph => out.push_str("</p>\n"),
                TagEnd::Heading(level) => {
                    out.push_str("</");
                    out.push_str(heading_tag(level));
                    out.push_str(">\n");
                }
                TagEnd::BlockQuote(_) => out.push_str("</blockquote>\n"),
                TagEnd::CodeBlock => out.push_str("</code></pre>\n"),
                TagEnd::HtmlBlock => out.push_str("</p>\n"),
                TagEnd::List(false) => out.push_str("</ul>\n"),
                TagEnd::List(true) => out.push_str("</ol>\n"),
                TagEnd::Item => out.push_str("</li>"),
                TagEnd::Table => {
                    if let Some(ts) = table_stack.pop()
                        && ts.body_open
                    {
                        out.push_str("</tbody>");
                    }
                    out.push_str("</table>\n");
                }
                TagEnd::TableHead => {
                    if let Some(ts) = table_stack.last_mut() {
                        ts.in_head = false;
                    }
                    out.push_str("</tr></thead>");
                }
                TagEnd::TableRow => out.push_str("</tr>"),
                TagEnd::TableCell => {
                    let in_head = table_stack.last().is_some_and(|ts| ts.in_head);
                    out.push_str(if in_head { "</th>" } else { "</td>" });
                }
                TagEnd::Emphasis => out.push_str("</em>"),
                TagEnd::Strong => out.push_str("</strong>"),
                TagEnd::Strikethrough => out.push_str("</del>"),
                TagEnd::Link => {
                    if link_stack.pop() == Some(true) {
                        out.push_str("</a>");
                    }
                }
                TagEnd::Image => {}
                _ => {}
            },
            Event::Text(text) => out.push_str(&escape_html(&text)),
            Event::Code(code) => {
                out.push_str("<code>");
                out.push_str(&escape_html(&code));
                out.push_str("</code>");
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                out.push_str(&escape_html(&html));
            }
            Event::SoftBreak => out.push('\n'),
            Event::HardBreak => out.push_str("<br>\n"),
            Event::Rule => out.push_str("<hr>\n"),
            Event::TaskListMarker(checked) => {
                if checked {
                    out.push_str("<input type=\"checkbox\" disabled checked> ");
                } else {
                    out.push_str("<input type=\"checkbox\" disabled> ");
                }
            }
            Event::InlineMath(m) | Event::DisplayMath(m) | Event::FootnoteReference(m) => {
                out.push_str(&escape_html(&m));
            }
        }
    }

    out
}

fn test_skill_line() -> String {
    TEST_SKILLS
        .iter()
        .map(|name| format!("`{name}`"))
        .collect::<Vec<_>>()
        .join("、")
}

/// User answer delivered to the project manager / execution session.
pub fn build_answer_text(
    task: &TaskRecord,
    question: &TaskQuestion,
    answer_text: &str,
) -> String {
    let trimmed = answer_text.trim();
    let adopted = question
        .recommendation
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .is_some_and(|r| r == trimmed);
    let mut lines = vec![
        format!("【任务台·答复】{}（{}）", task.title, task.id),
        String::new(),
        format!("- 问题: {}", question.text),
        format!("- 用户答复: {}", trimmed),
    ];
    if adopted {
        lines.push(String::new());
        lines.push("（用户一键采纳了推荐答案：按推荐口径继续推进。）".to_string());
    }
    lines.push(String::new());
    lines.push("按这条答复继续推进任务。".to_string());
    lines.join("\n")
}

/// Per-captain persona text: category charter + task brief.
pub fn build_charter_persona(category: &str, charter: &str, task: &TaskRecord) -> String {
    let charter_body = if charter.trim().is_empty() {
        "（该类别暂无章程，按任务简报执行。）"
    } else {
        charter.trim()
    };
    let review = if task.needs_final_review {
        "是（完成后回报，等待用户终审，勿自行关单）"
    } else {
        "否"
    };
    [
        format!("你是「队长·{category}」会话，负责类别 {category} 的任务执行。"),
        String::new(),
        "## 类别章程".to_string(),
        charter_body.to_string(),
        String::new(),
        "## 任务简报".to_string(),
        format!("- taskId: {}", task.id),
        format!("- 标题: {}", task.title),
        "- 需求:".to_string(),
        task.content.trim().to_string(),
        format!(
            "- 任务目录（你的工作目录；cwd 继承 Manager，务必在此目录内工作）: {}",
            task.directory
        ),
        format!("- 需终审: {review}"),
        String::new(),
        "## 纪律".to_string(),
        "- 开工前用 task_claim 领取派发给你的任务。".to_string(),
        "- 完成、受阻或需要澄清时，必须用 task_report 回报：状态 + 报告正文 + 证据路径（文件/命令输出等）。".to_string(),
        "- 无证据的完成回报会被 Manager 打回。".to_string(),
    ]
    .join("\n")
}

/// Reuse-delivery brief for an existing captain session (charter already lives in persona).
pub fn build_dispatch_brief(task: &TaskRecord) -> String {
    let category = task
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未分类");
    let review = if task.needs_final_review {
        "是（完成后回报，等待用户终审，勿自行关单）"
    } else {
        "否"
    };
    [
        format!("【任务派发】类别 {category}"),
        String::new(),
        format!("- taskId: {}", task.id),
        format!("- 标题: {}", task.title),
        "- 需求:".to_string(),
        task.content.trim().to_string(),
        format!("- 任务目录（你的工作目录）: {}", task.directory),
        format!("- 需终审: {review}"),
        String::new(),
        "开工前 task_claim 领取；完成或受阻时 task_report 回报（状态 + 报告 + 证据路径）。"
            .to_string(),
    ]
    .join("\n")
}

/// Assignment message sent to the global console manager (routing only).
pub fn build_console_assignment(
    text: &str,
    cwd: Option<&str>,
    sources: Option<&[String]>,
    workspaces: &[WorkspaceBrief],
) -> String {
    let mut lines = vec![
        "【任务台·指派】用户把这件事交给你：".to_string(),
        String::new(),
        text.trim().to_string(),
    ];
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(String::new());
        lines.push(format!(
            "- 项目路径（原样传给 task_dispatch_project 的 cwd，不要向上找仓库根）: {dir}"
        ));
    }
    if let Some(srcs) = sources {
        let clean: Vec<&str> = srcs
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if !clean.is_empty() {
            lines.push(format!(
                "- 本单订阅的触发器: {}（派单时原样传给 task_dispatch_project 的 sources）",
                clean.join(" / ")
            ));
        }
    }
    if !workspaces.is_empty() {
        lines.push(String::new());
        lines.push("## 可用工作区（路径 — 用途关键词）".to_string());
        for ws in workspaces {
            let desc = ws
                .purpose
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let t = ws.title.trim();
                    if t.is_empty() { None } else { Some(t) }
                });
            match desc {
                Some(d) => lines.push(format!("- {} — {}", ws.path, d)),
                None => lines.push(format!("- {}", ws.path)),
            }
        }
    }
    lines.extend([
        String::new(),
        "你只做一件事：调用 task_dispatch_project 派给该项目的项目管理器。".to_string(),
        "- 有「项目路径」就原样传 cwd，**不要改成上层目录**：host 会在那个目录建仓库与 worktree。".to_string(),
        "- 没有项目路径时，先按正文与各工作区用途关键词的匹配度选 cwd；匹配不上再看正文里的绝对路径，或调 task_console_state 看已有哪些项目。".to_string(),
        "- 你没有 shell、没有文件读写，只能用 task_* 工具；不要输出工具格式的文本，直接发起工具调用。".to_string(),
    ]);
    lines.join("\n")
}

/// Brief delivered to the project manager (fixes C6: uses `task_start_execution`, zero legacy references).
pub fn build_project_brief(task: &TaskRecord, is_reused: bool) -> String {
    let project = task
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&task.directory);
    let sources_text = task
        .sources
        .as_deref()
        .map(|items| {
            items
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "无（只按本单内容执行）".to_string());
    let heading = if is_reused {
        format!("【续派任务】{}", task.title)
    } else {
        format!("【新任务】{}", task.title)
    };
    let mut lines = vec![
        heading,
        String::new(),
        format!("- taskId: {}", task.id),
        format!("- 项目: {project}"),
        format!("- 订阅触发器: {sources_text}"),
    ];
    if is_reused {
        lines.push("- 说明: 复用已有未完成任务卡，请在原任务卡上继续推进，不要重复建单。".to_string());
    }
    lines.extend([
        "- 需求:".to_string(),
        task.content.trim().to_string(),
        String::new(),
        "执行约束（ADR-0014 v0.1 允许清单，硬性）：只产 patch；不 push、不开 PR、不碰受保护分支、不跨仓库。".to_string(),
        format!(
            "需要动手时调用 `task_start_execution({{ taskId: \"{}\" }})` 启动或唤醒该任务的执行会话（不要自己写代码，也不要自行另建会话）。",
            task.id
        ),
        "执行会话回报的「问题」和「下一步」请用 `task_question` / `task_next_step` 落回这张任务卡；你能按推荐且保险的方式决定的就直接决定并写清理由，定不了的才留给用户。".to_string(),
    ]);
    lines.join("\n")
}

/// Kickoff brief delivered to the standard execution session.
pub fn build_execution_brief(task: &TaskRecord) -> String {
    let project = task
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&task.directory);
    let mut lines = vec![
        format!("【执行任务】{}", task.title),
        String::new(),
        format!("- taskId: {}", task.id),
        format!("- 项目: {project}"),
    ];
    if !task.directory.trim().is_empty() {
        lines.push(format!(
            "- 工作目录（干活就在这里，用 bash 的 workdir 参数或 cd 进去）: {}",
            task.directory
        ));
    }
    if let Some(branch) = task
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("- 任务分支: {branch}"));
    }
    lines.extend([
        "- 需求:".to_string(),
        task.content.trim().to_string(),
        String::new(),
        "收尾（必须做）：用 `task_report` 把结果写回卡片 ——".to_string(),
        format!(
            "  task_report({{ taskId: \"{}\", status: \"waiting-check\", text: \"做了什么/怎么验收\", evidence: [\"分支 …\", \"提交 …\", \"验收命令输出 …\"] }})",
            task.id
        ),
        "  状态说明：干完且验收命令自己跑过 → `waiting-check`（待人测试）；做不下去 → `problem` 并写清卡在哪。".to_string(),
        "  没有这一步，卡片会永远停在 in-progress，用户看不到\"待测试\"。".to_string(),
        String::new(),
        "允许清单（v0.1 硬性）：只产 patch；不 push、不开 PR、不碰受保护分支、不跨仓库。".to_string(),
        "遇到必须由人拍板的选择，把问题写成一行「问题：…（建议：…）」，不要自行猜测继续。".to_string(),
        "做完把结论与证据路径写清。".to_string(),
    ]);
    lines.join("\n")
}

/// User reply delivered from the task card to the active captain/execution conversation.
pub fn build_reply_text(task: &TaskRecord, text: &str) -> String {
    [
        "【用户回复】".to_string(),
        format!("- taskId: {}", task.id),
        format!("- 标题: {}", task.title),
        String::new(),
        text.to_string(),
        String::new(),
        "请据此继续推进；完成、受阻或还需澄清时用 task_report 回报（状态 + 报告 + 证据路径）。"
            .to_string(),
    ]
    .join("\n")
}

/// Nudge message delivered to the captain when nudging an in-flight task.
pub fn build_nudge_text(task: &TaskRecord) -> String {
    [
        "【催办】".to_string(),
        format!("- taskId: {}", task.id),
        format!("- 标题: {}", task.title),
        format!("- 当前状态: {}", task.status.as_str()),
        String::new(),
        "请立即回报进展或完成情况：task_report（状态 + 报告 + 证据路径）。无法推进也请回报受阻原因。"
            .to_string(),
    ]
    .join("\n")
}

/// Auto-generated manual test document shown when a task enters `waiting-check`.
pub fn build_test_doc_markdown(task: &TaskRecord) -> String {
    let title = sanitize_heading(&task.title);
    let mut lines = vec![
        format!("# {title} · 测试文档"),
        String::new(),
        format!("- 任务 id: {}", md_inline_code(&task.id)),
        format!("- 状态: {}", md_inline_code(task.status.as_str())),
        format!("- 目录: {}", md_inline_code(&task.directory)),
    ];
    if let Some(branch) = task
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("- 分支: {}", md_inline_code(branch)));
    }
    lines.extend([
        format!("- 生成: {}", format_iso_utc(task.updated_at)),
        String::new(),
        "_这是进入待测试时按人工测试模板自动生成的一份；人工测完会把它换成正式测试文档。_"
            .to_string(),
        String::new(),
        "## 一、要测什么".to_string(),
        String::new(),
        task.content.trim().to_string(),
        String::new(),
        "### 改动与证据（来自执行汇报）".to_string(),
        String::new(),
    ]);
    let evidence: &[String] = task
        .report
        .as_ref()
        .and_then(|r| r.evidence.as_deref())
        .unwrap_or(&[]);
    if let Some(report) = &task.report {
        lines.push(report.text.trim().to_string());
        lines.push(String::new());
    }
    if evidence.is_empty() {
        lines.push("（汇报里没给证据：先看这个目录里的提交与 diff，别凭空写结论。）".to_string());
    } else {
        for item in evidence {
            lines.push(format!("- {}", md_inline_code(item)));
        }
    }
    let fail_call = format!(
        "task_report({{ taskId: {:?}, status: \"problem\", text: \"测试没过：…\" }})",
        task.id
    );
    lines.extend([
        String::new(),
        "## 二、怎么测（人工测试，逐项做完）".to_string(),
        String::new(),
        format!("强制技能（动手前先加载）：{}", test_skill_line()),
        String::new(),
        "### 1. 列出要测的功能与流程".to_string(),
        String::new(),
        "- 结合「一、要测什么」里的需求与改动，把需要人工验证的功能点逐条列出来；".to_string(),
        "- 对每条写明：操作步骤、预期结果、在哪个页面/窗口操作。".to_string(),
        String::new(),
        "### 2. 按流程真操作一遍".to_string(),
        String::new(),
        "- 按 `write-manual-test-doc` 的模板，把每条功能点的人工测试用例写进正式文档；".to_string(),
        "- 逐条执行，记录「操作了什么 → 看到了什么 → 符不符合预期」；".to_string(),
        "- 失败的留下截图路径或报错输出。".to_string(),
        String::new(),
        "## 三、收尾".to_string(),
        String::new(),
        "- `verification-before-completion` 核对：每个结论都有命令输出或截图撑着；".to_string(),
        "- 测完用 `task_test_doc({ taskId, text })` 把这份文档换成正式版（人工测试文档）：逐项写「功能点 / 操作步骤 / 预期结果 / 实际结果 / 结论」；".to_string(),
        format!(
            "- 测试没过就用 {} 说清卡在哪，别自己改状态。",
            md_inline_code(&fail_call)
        ),
        String::new(),
    ]);
    lines.join("\n")
}

/// Test brief sent to the execution session upon entering `waiting-check`.
pub fn build_test_brief(task: &TaskRecord) -> String {
    let evidence: &[String] = task
        .report
        .as_ref()
        .and_then(|r| r.evidence.as_deref())
        .unwrap_or(&[]);
    let evidence_line = if evidence.is_empty() {
        "汇报里没有证据：先看工作目录的提交与 diff。".to_string()
    } else {
        format!("证据：{}", evidence.join(" / "))
    };
    let submit_call = format!("task_test_doc({{ taskId: {:?}, text: \"…\" }})", task.id);
    [
        format!("【进入待测试】{}", sanitize_heading(&task.title)),
        format!("- taskId: {}", task.id),
        format!("- 目录: {}", task.directory),
        "- 卡片「测试文档」窗口已生成这一单要测什么，按它来。".to_string(),
        String::new(),
        "需求：".to_string(),
        task.content.trim().to_string(),
        String::new(),
        format!("强制技能（第一步就加载）：{}", test_skill_line()),
        String::new(),
        "必须做完这两段再收工：".to_string(),
        "1) 列出要测的功能与流程，写明操作步骤、预期结果、在哪个页面/窗口操作；".to_string(),
        "2) 按 `write-manual-test-doc` 模板，逐条执行人工测试，记录「操作了什么 → 看到了什么 → 符不符合预期」，失败的留下截图路径或报错输出。".to_string(),
        String::new(),
        format!(
            "测完用 {} 交回正式测试文档（逐项写功能点 / 操作步骤 / 预期结果 / 实际结果 / 结论，以及人工测试时看到的情况）。",
            md_inline_code(&submit_call)
        ),
        evidence_line,
        "测试没过用 task_report(status: \"problem\") 说明卡在哪；不要自己改卡片状态。".to_string(),
    ]
    .join("\n")
}

/// Populate or regenerate `task.test_doc` when entering `waiting-check`.
///
/// Fixes I5: when `force_new_round` is true (e.g. a task without `report` re-enters
/// `waiting-check`), always regenerate the test document instead of keeping a stale
/// document whose `at >= 0` accidentally satisfied `doc.at >= report.at.unwrap_or(0)`.
/// Returns `true` if `task.test_doc` was newly generated/replaced, `false` if preserved.
pub fn apply_test_doc_for_round(
    task: &mut TaskRecord,
    at: i64,
    force_new_round: bool,
) -> bool {
    if !force_new_round
        && let Some(existing) = &task.test_doc
    {
        let report_at = task.report.as_ref().map(|r| r.at).unwrap_or(0);
        if existing.at >= report_at {
            return false;
        }
    }
    let text = build_test_doc_markdown(task);
    let html = render_markdown_safe_html(&text);
    task.test_doc = Some(TaskTestDoc {
        text,
        at,
        origin: TestDocOrigin::Generated,
        html: Some(html),
    });
    true
}

/// Populate `task.test_doc.html` using the strict whitelist Markdown renderer.
pub fn attach_test_doc_html(task: &mut TaskRecord) {
    if let Some(doc) = task.test_doc.as_mut() {
        doc.html = Some(render_markdown_safe_html(&doc.text));
    }
}

/// Collect report metadata rows shared by both Markdown and HTML renderers.
fn report_metadata_rows(task: &TaskRecord, local_time: bool) -> Vec<(&'static str, String)> {
    let fmt_ts = |ts: i64| {
        if local_time {
            format_local_cn(ts)
        } else {
            format_iso_utc(ts)
        }
    };
    let mut rows = vec![
        ("任务 id", task.id.clone()),
        ("状态", task.status.as_str().to_string()),
        ("目录", task.directory.clone()),
        ("创建", fmt_ts(task.created_at)),
        ("更新", fmt_ts(task.updated_at)),
    ];
    if let Some(project) = task
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rows.push(("项目", project.to_string()));
    }
    if let Some(branch) = task
        .worktree_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rows.push(("分支", branch.to_string()));
    }
    if let Some(commit) = task
        .merge_commit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rows.push(("合并提交", commit.to_string()));
    }
    if let Some(situation) = task.situation {
        rows.push(("场景", situation.as_str().to_string()));
    }
    if let Some(category) = task
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rows.push(("类别", category.to_string()));
    }
    if let Some(session_id) = task
        .captain_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rows.push(("执行对话", session_id.to_string()));
        rows.push(("派发轮次", task.dispatch_round.to_string()));
    }
    if task.needs_final_review {
        rows.push(("需终审", "是".to_string()));
    }
    rows
}

/// Standalone Markdown execution report with complete metadata and backtick-safe formatting.
pub fn build_report_markdown(task: &TaskRecord) -> String {
    let title = sanitize_heading(&task.title);
    let mut lines = vec![format!("# {title}"), String::new()];
    for (key, value) in report_metadata_rows(task, false) {
        if key == "创建" || key == "更新" || key == "派发轮次" || key == "需终审" {
            lines.push(format!("- {key}: {value}"));
        } else {
            lines.push(format!("- {key}: {}", md_inline_code(&value)));
        }
    }
    if let Some(err) = task
        .merge_error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(String::new());
        lines.push("## 合并错误".to_string());
        lines.push(String::new());
        for line in err.lines() {
            lines.push(format!("> {line}"));
        }
    }
    lines.extend([
        String::new(),
        "## 任务内容".to_string(),
        String::new(),
        task.content.trim().to_string(),
        String::new(),
        "## 执行汇报".to_string(),
        String::new(),
    ]);
    match &task.report {
        None => lines.push("（暂无汇报）".to_string()),
        Some(report) => {
            let ts = format_iso_utc(report.at);
            if !ts.is_empty() {
                lines.push(format!("_{ts}_"));
                lines.push(String::new());
            }
            lines.push(report.text.trim().to_string());
            if let Some(evidence) = report.evidence.as_deref()
                && !evidence.is_empty()
            {
                lines.push(String::new());
                lines.push("### 证据".to_string());
                lines.push(String::new());
                for item in evidence {
                    lines.push(format!("- {}", md_inline_code(item)));
                }
            }
        }
    }
    if let Some(reply) = &task.last_reply {
        lines.push(String::new());
        lines.push("## 用户回复".to_string());
        lines.push(String::new());
        let ts = format_iso_utc(reply.at);
        if !ts.is_empty() {
            lines.push(format!("_{ts}_"));
            lines.push(String::new());
        }
        lines.push(reply.text.clone());
    }
    lines.push(String::new());
    lines.join("\n")
}

/// Self-contained HTML5 execution report with metadata aligned to Markdown,
/// safe Markdown rendering for content/report/reply, and prominent `mergeError` display.
pub fn build_report_html(task: &TaskRecord) -> String {
    let title = sanitize_heading(&task.title);
    let mut html = String::with_capacity(2048);
    html.push_str("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">");
    html.push_str("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
    html.push_str("<title>");
    html.push_str(&escape_html(&title));
    html.push_str(" · 执行汇报</title><style>");
    html.push_str(REPORT_HTML_STYLE);
    html.push_str("</style></head><body><main><h1>");
    html.push_str(&escape_html(&title));
    html.push_str("</h1><dl>");
    for (key, value) in report_metadata_rows(task, true) {
        html.push_str("<dt>");
        html.push_str(&escape_html(key));
        html.push_str("</dt><dd><code>");
        html.push_str(&escape_html(&value));
        html.push_str("</code></dd>");
    }
    html.push_str("</dl>");

    if let Some(err) = task
        .merge_error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        html.push_str("<section class=\"merge-error\" role=\"alert\"><h2>合并错误</h2><p>");
        html.push_str(&escape_html(err));
        html.push_str("</p></section>");
    }

    html.push_str("<h2>任务内容</h2><div class=\"md-body\">");
    html.push_str(&render_markdown_safe_html(&task.content));
    html.push_str("</div><h2>执行汇报</h2>");
    match &task.report {
        None => html.push_str("<p>（暂无汇报）</p>"),
        Some(report) => {
            let ts = format_local_cn(report.at);
            if !ts.is_empty() {
                html.push_str("<p class=\"time\">");
                html.push_str(&escape_html(&ts));
                html.push_str("</p>");
            }
            html.push_str("<div class=\"md-body\">");
            html.push_str(&render_markdown_safe_html(&report.text));
            html.push_str("</div>");
            if let Some(evidence) = report.evidence.as_deref()
                && !evidence.is_empty()
            {
                html.push_str("<h3>证据</h3><ul>");
                for item in evidence {
                    html.push_str("<li><code>");
                    html.push_str(&escape_html(item));
                    html.push_str("</code></li>");
                }
                html.push_str("</ul>");
            }
        }
    }

    if let Some(reply) = &task.last_reply {
        html.push_str("<h2>用户回复</h2>");
        let ts = format_local_cn(reply.at);
        if !ts.is_empty() {
            html.push_str("<p class=\"time\">");
            html.push_str(&escape_html(&ts));
            html.push_str("</p>");
        }
        html.push_str("<div class=\"md-body\">");
        html.push_str(&render_markdown_safe_html(&reply.text));
        html.push_str("</div>");
    }

    html.push_str("</main></body></html>");
    html
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{RunMode, Status, TaskReport, TaskSituation, TextStamp, MAX_EPOCH_MS};
    use std::collections::BTreeMap;

    fn sample_task() -> TaskRecord {
        TaskRecord {
            id: "task-1".to_string(),
            title: "把面板做完".to_string(),
            content: "点一下测试文档要能看到要测什么".to_string(),
            status: Status::WaitingCheck,
            run_mode: RunMode::Cwd,
            directory: "/repo".to_string(),
            situation: None,
            worktree_branch: None,
            merge_commit: None,
            merge_error: None,
            auto_retries: None,
            conversations: None,
            category: None,
            captain_session_id: None,
            dispatch_round: 1,
            report: None,
            test_doc: None,
            test_started_at: None,
            execution_started_at: None,
            needs_final_review: false,
            last_nudge_at: None,
            last_reply: None,
            console_session_id: None,
            project: Some("/repo".to_string()),
            sources: None,
            questions: None,
            next_steps: None,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_060_000,
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn escape_html_escapes_all_five_chars_including_single_quote() {
        assert_eq!(
            escape_html("<a href=\"x\" title='y'>&</a>"),
            "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;"
        );
    }

    #[test]
    fn timestamp_formatters_never_panic_on_invalid_epochs() {
        assert_eq!(format_iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_local_cn(0), "1970-01-01 08:00:00");
        assert_eq!(format_iso_utc(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
        assert_eq!(format_local_cn(1_700_000_000_000), "2023-11-15 06:13:20");
        for bad in [-1, i64::MIN, i64::MAX, MAX_EPOCH_MS, MAX_EPOCH_MS + 1, 8_270_000_000_000_000] {
            assert_eq!(format_iso_utc(bad), "", "bad iso for {bad}");
            assert_eq!(format_local_cn(bad), "", "bad cn for {bad}");
        }
    }

    #[test]
    fn markdown_safe_html_blocks_all_xss_css_and_csrf_payloads() {
        let payload = concat!(
            "<script>alert(1)</script>\n\n",
            "<style>body{display:none}</style>\n\n",
            "<form action=\"/plugins/dsh-task-manager/tasks\"><button>go</button></form>\n\n",
            "<iframe src=\"https://evil.example\"></iframe>\n\n",
            "inline <img src=\"/plugins/dsh-task-manager/delete\" onerror=\"alert(1)\"> end\n\n",
            "![csrf img](/plugins/dsh-task-manager/delete)\n\n",
            "![<script>x</script>](https://evil.example/a.png)\n\n",
            "[js](javascript:alert(1)) ",
            "[JS](  JaVaScRiPt:alert(1)) ",
            "[tab](java&#x09;script:alert(1)) ",
            "[data](data:text/html,<script>alert(1)</script>) ",
            "[rel](/plugins/dsh-task-manager/delete) ",
            "[proto](//evil.example/x) ",
            "[ok](https://example.com/a?b=1&c=2 \"it's\") ",
            "[mail](mailto:ops@example.com)\n",
        );
        let html = render_markdown_safe_html(payload);
        for forbidden in [
            "<script", "<style", "<form", "<iframe", "<img", "<svg",
            "onerror=\"", "javascript:", "data:text", "href=\"/plugins", "href=\"//evil",
        ] {
            assert!(!html.to_ascii_lowercase().contains(forbidden), "leaked {forbidden} in: {html}");
        }
        assert!(html.contains("&lt;img src=&quot;/plugins/dsh-task-manager/delete&quot; onerror=&quot;alert(1)&quot;&gt;"));
        // Strictly verify every emitted HTML tag is inside the whitelist.
        let tag_re = regex::Regex::new(r"</?([a-zA-Z0-9]+)([^>]*)>").unwrap();
        let allowed = [
            "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
            "ul", "ol", "li", "blockquote", "pre", "code",
            "em", "strong", "del", "table", "thead", "tbody", "tr", "th", "td",
            "a", "input",
        ];
        for cap in tag_re.captures_iter(&html) {
            let tag = cap[1].to_ascii_lowercase();
            assert!(allowed.contains(&tag.as_str()), "non-whitelisted tag <{tag}> in: {html}");
        }
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("&lt;style&gt;body{display:none}&lt;/style&gt;"));
        assert!(html.contains("[csrf img]"));
        assert!(html.contains("[&lt;script&gt;x&lt;/script&gt;]"));
        assert!(html.contains("<a href=\"https://example.com/a?b=1&amp;c=2\" title=\"it&#39;s\" target=\"_blank\" rel=\"noopener noreferrer\">ok</a>"));
        assert!(html.contains("<a href=\"mailto:ops@example.com\" target=\"_blank\" rel=\"noopener noreferrer\">mail</a>"));
    }

    #[test]
    fn markdown_safe_html_renders_tables_strikethrough_tasklists_and_code() {
        let md = concat!(
            "# Title\n\n",
            "~~old~~ **bold** *em* `code`\n\n",
            "- [x] done\n- [ ] todo\n\n",
            "| A | B |\n|---|---|\n| 1 | 2 |\n\n",
            "```rust\nfn f() {}\n```\n\n",
            "```rust\" onclick=\"alert(1)\nfn g() {}\n```\n",
        );
        let html = render_markdown_safe_html(md);
        assert!(html.contains("<h1>Title</h1>"));
        assert!(html.contains("<del>old</del>"));
        assert!(html.contains("<strong>bold</strong>"));
        assert!(html.contains("<em>em</em>"));
        assert!(html.contains("<code>code</code>"));
        assert!(html.contains("<input type=\"checkbox\" disabled checked> done"));
        assert!(html.contains("<input type=\"checkbox\" disabled> todo"));
        assert!(html.contains("<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>"));
        assert!(html.contains("<pre><code class=\"language-rust\">fn f() {}"));
        assert!(!html.contains("onclick="));

        let extra = "> quote\n\n---\n\n5. five\n\nline1  \nline2\n\n![**bold** `c`](https://evil.example/x.png)\n\n<svg onload=alert(1)></svg>";
        let extra_html = render_markdown_safe_html(extra);
        assert!(extra_html.contains("<blockquote><p>quote</p>\n</blockquote>"));
        assert!(extra_html.contains("<hr>"));
        assert!(extra_html.contains("<ol start=\"5\"><li>five</li></ol>"));
        assert!(extra_html.contains("<br>"));
        assert!(extra_html.contains("[bold c]"));
        assert!(!extra_html.contains("<svg"));
        assert!(!extra_html.contains("<img"));
    }

    #[test]
    fn build_project_brief_uses_task_start_execution_and_has_zero_superagent_refs() {
        let mut task = sample_task();
        task.sources = Some(vec!["git-push".to_string(), "ci".to_string()]);
        let fresh = build_project_brief(&task, false);
        assert!(fresh.contains("【新任务】把面板做完"));
        assert!(fresh.contains("task_start_execution"));
        assert!(fresh.contains("git-push / ci"));
        assert!(!fresh.to_ascii_lowercase().contains("superagent"));

        let reused = build_project_brief(&task, true);
        assert!(reused.contains("【续派任务】把面板做完"));
        assert!(reused.contains("task_start_execution"));
        assert!(!reused.to_ascii_lowercase().contains("superagent"));
    }

    #[test]
    fn build_console_assignment_and_other_briefs() {
        let ws = vec![WorkspaceBrief {
            title: "demo".to_string(),
            path: "/home/sx/projects/demo".to_string(),
            purpose: Some("演示、demo".to_string()),
        }];
        let msg = build_console_assignment("做个价格对比", None, Some(&[]), &ws);
        assert!(msg.contains("## 可用工作区（路径 — 用途关键词）"));
        assert!(msg.contains("- /home/sx/projects/demo — 演示、demo"));
        let no_ws = build_console_assignment("做个对比", Some("/repo"), None, &[]);
        assert!(!no_ws.contains("## 可用工作区"));
        assert!(no_ws.contains("/repo"));

        let mut task = sample_task();
        task.category = Some("backend".to_string());
        task.needs_final_review = true;
        let q = TaskQuestion {
            id: "q1".to_string(),
            text: "选方案 A 还是 B？".to_string(),
            recommendation: Some("方案 A".to_string()),
            at: 100,
            answer: None,
        };
        let ans = build_answer_text(&task, &q, "方案 A");
        assert!(ans.contains("一键采纳了推荐答案"));
        let custom = build_answer_text(&task, &q, "方案 B");
        assert!(!custom.contains("一键采纳了推荐答案"));

        assert!(build_charter_persona("backend", "", &task).contains("该类别暂无章程"));
        assert!(build_dispatch_brief(&task).contains("【任务派发】类别 backend"));
        assert!(build_execution_brief(&task).contains("task_report"));
        assert!(build_reply_text(&task, "继续").contains("【用户回复】"));
        assert!(build_nudge_text(&task).contains("【催办】"));
        assert!(build_test_brief(&task).contains("task_test_doc"));
    }

    #[test]
    fn apply_test_doc_for_round_fixes_i5_without_report_and_preserves_newer_session_doc() {
        let mut task = sample_task();
        task.report = Some(TaskReport {
            text: "第一轮".to_string(),
            at: 5,
            evidence: None,
            status: Some(Status::WaitingCheck),
        });
        task.test_doc = Some(TaskTestDoc {
            text: "## 正式测试文档".to_string(),
            at: 9,
            origin: TestDocOrigin::Session,
            html: None,
        });
        assert!(!apply_test_doc_for_round(&mut task, 10, false));
        assert_eq!(task.test_doc.as_ref().unwrap().text, "## 正式测试文档");

        attach_test_doc_html(&mut task);
        assert!(task.test_doc.as_ref().unwrap().html.as_deref().unwrap().contains("<h2>正式测试文档</h2>"));

        task.report = Some(TaskReport {
            text: "第二轮返工".to_string(),
            at: 12,
            evidence: None,
            status: Some(Status::WaitingCheck),
        });
        assert!(apply_test_doc_for_round(&mut task, 13, false));
        assert_eq!(task.test_doc.as_ref().unwrap().origin, TestDocOrigin::Generated);
        assert_eq!(task.test_doc.as_ref().unwrap().at, 13);

        // I5: task with NO report re-entering waiting-check a second time.
        let mut no_report = sample_task();
        no_report.report = None;
        assert!(apply_test_doc_for_round(&mut no_report, 100, false));
        assert_eq!(no_report.test_doc.as_ref().unwrap().at, 100);
        assert!(!apply_test_doc_for_round(&mut no_report, 105, false));
        assert!(apply_test_doc_for_round(&mut no_report, 200, true));
        assert_eq!(no_report.test_doc.as_ref().unwrap().at, 200);
        assert!(no_report.test_doc.as_ref().unwrap().html.is_some());
    }

    #[test]
    fn test_doc_and_report_escape_newlines_backticks_and_render_merge_error() {
        let mut task = sample_task();
        task.title = "标题第一行\n## 伪造标题 <script>x</script>".to_string();
        task.worktree_branch = Some("feat/`evil`".to_string());
        task.merge_commit = Some("abc1234".to_string());
        task.merge_error = Some("CONFLICT in 'a.rs' <script>alert(1)</script>".to_string());
        task.situation = Some(TaskSituation::Complex);
        task.captain_session_id = Some("session-cap".to_string());
        task.needs_final_review = true;
        task.content = "内容 **加粗** <script>bad()</script>".to_string();
        task.report = Some(TaskReport {
            text: "完成 ![x](/plugins/csrf) [ok](https://example.com)".to_string(),
            at: 1_700_000_030_000,
            evidence: Some(vec!["path/with`backtick".to_string()]),
            status: Some(Status::WaitingCheck),
        });
        task.last_reply = Some(TextStamp {
            text: "收到 <style>x</style>".to_string(),
            at: 1_700_000_050_000,
        });

        let test_doc = build_test_doc_markdown(&task);
        for skill in TEST_SKILLS {
            assert!(test_doc.contains(skill));
        }
        assert!(test_doc.starts_with("# 标题第一行 ## 伪造标题 <script>x</script> · 测试文档\n"));
        assert!(test_doc.contains("`` feat/`evil` ``"));
        assert!(test_doc.contains("``path/with`backtick``"));
        assert!(test_doc.contains("task_test_doc"));

        let md = build_report_markdown(&task);
        assert!(md.starts_with("# 标题第一行 ## 伪造标题 <script>x</script>\n"));
        assert!(md.contains("abc1234"));
        assert!(md.contains("## 合并错误"));
        assert!(md.contains("`` feat/`evil` ``"));

        let html = build_report_html(&task);
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains("class=\"merge-error\""));
        assert!(html.contains("&#39;a.rs&#39;"));
        assert!(html.contains("<strong>加粗</strong>"));
        assert!(html.contains("target=\"_blank\" rel=\"noopener noreferrer\""));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img"));
        assert!(!html.contains("<style>x</style>"));
    }

    #[test]
    fn report_html_style_uses_dracula_dark_palette_tokens() {
        for token in [
            "@media(prefers-color-scheme:dark)",
            "#282a36",
            "#21222c",
            "#2d303e",
            "#343746",
            "#f8f8f2",
            "#c5cde8",
            "#bd93f9",
            "#ff6e6e",
            "#50fa7b",
            "#ffb86c",
            "rgba(98,114,164,.32)",
        ] {
            assert!(
                REPORT_HTML_STYLE.contains(token),
                "expected Dracula dark mode token {token} in REPORT_HTML_STYLE"
            );
        }
    }
}
