use crate::bridge::{RawSessionRow, RawWorkspaceRow};
use crate::git::{self, canonicalize_best_effort, normalize_lexical, path_to_string};
use crate::models::{ContextInfo, ConversationSummary, WorkspaceBrief, WorkspaceEntry};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

const MAX_BRIEFS: usize = 20;
const MAX_SKILL_DESCRIPTIONS: usize = 3;
const MAX_SINGLE_SKILL_CHARS: usize = 120;
const MAX_PURPOSE_CHARS: usize = 240;
const MAX_HEAD_BYTES: usize = 2048;

pub async fn build_context(
    session_cwd: Option<&str>,
    raw_workspaces: &[RawWorkspaceRow],
    process_cwd: &Path,
) -> ContextInfo {
    let mut workspaces = Vec::new();
    for row in raw_workspaces {
        let Some(raw_path) = clean_abs_path(row.path.as_deref()) else {
            continue;
        };
        let clean_path = path_to_string(&normalize_lexical(Path::new(raw_path)));
        let title = row
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_path)
            .to_string();
        workspaces.push(WorkspaceEntry {
            title,
            path: clean_path,
        });
    }

    let chosen_dir: PathBuf = if let Some(cwd) = clean_abs_path(session_cwd) {
        PathBuf::from(cwd)
    } else if let Some(first_ws) = workspaces
        .iter()
        .find(|ws| Path::new(&ws.path).is_absolute())
    {
        PathBuf::from(&first_ws.path)
    } else {
        process_cwd.to_path_buf()
    };

    let current_dir = path_to_string(&canonicalize_best_effort(&chosen_dir).await);
    let current_path = Path::new(&current_dir);
    let repo_root = git::find_repo_root(current_path).await;
    let worktrees = match &repo_root {
        Some(root) => git::list_worktrees(Path::new(root), current_path).await,
        None => Vec::new(),
    };

    ContextInfo {
        current_dir,
        repo_root,
        workspaces,
        worktrees,
    }
}

pub fn conversations_for(task_dir: &str, sessions: &[RawSessionRow]) -> Vec<ConversationSummary> {
    let Some(norm_dir) = normalize_match_dir(task_dir) else {
        return Vec::new();
    };
    // Reject filesystem root '/' to prevent matching every session on the host (fixes I10).
    if norm_dir == "/" {
        return Vec::new();
    }

    let mut summaries = Vec::new();
    for session in sessions {
        if session.id.trim().is_empty() {
            continue;
        }
        let Some(raw_cwd) = session.cwd.as_deref() else {
            continue;
        };
        let Some(norm_cwd) = normalize_match_dir(raw_cwd) else {
            continue;
        };
        let matched = norm_cwd == norm_dir
            || (norm_cwd.len() > norm_dir.len()
                && norm_cwd.starts_with(&norm_dir)
                && norm_cwd.as_bytes()[norm_dir.len()] == b'/');
        if !matched {
            continue;
        }
        let stripped = session.id.strip_prefix("session-").unwrap_or(&session.id);
        let short_id: String = if stripped.is_empty() {
            session.id.chars().take(8).collect()
        } else {
            stripped.chars().take(8).collect()
        };
        summaries.push(ConversationSummary {
            id: session.id.clone(),
            short_id,
            cwd: Some(raw_cwd.to_string()),
            created_at: session.created_at,
            origin: session
                .origin
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
        });
    }
    summaries.sort_by(|a, b| {
        b.created_at
            .unwrap_or(0)
            .cmp(&a.created_at.unwrap_or(0))
            .then_with(|| a.id.cmp(&b.id))
    });
    summaries
}

pub async fn collect_workspace_briefs(
    workspaces: &[RawWorkspaceRow],
    state_dir: &Path,
    home_dir: Option<&Path>,
) -> Vec<WorkspaceBrief> {
    let state_lex = normalize_lexical(state_dir);
    let state_canon = canonicalize_best_effort(state_dir).await;
    let home_lex = home_dir.map(normalize_lexical);
    let home_canon = match home_dir {
        Some(h) => Some(canonicalize_best_effort(h).await),
        None => None,
    };
    let tmp_lex = Path::new("/tmp");
    let tmp_canon = canonicalize_best_effort(tmp_lex).await;

    // BTreeMap deduplicates and yields deterministic path-sorted ordering.
    let mut unique: BTreeMap<String, Option<String>> = BTreeMap::new();
    for row in workspaces {
        let Some(raw_str) = clean_abs_path(row.path.as_deref()) else {
            continue;
        };
        let raw_path = Path::new(raw_str);
        let lex_path = normalize_lexical(raw_path);
        if lex_path.starts_with(tmp_lex) || lex_path.starts_with(&state_lex) {
            continue;
        }
        if home_lex.as_ref().is_some_and(|h| &lex_path == h) {
            continue;
        }
        let Ok(meta) = tokio::fs::metadata(raw_path).await else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let canon_path = canonicalize_best_effort(raw_path).await;
        if canon_path.starts_with(&state_canon)
            || canon_path.starts_with(tmp_lex)
            || canon_path.starts_with(&tmp_canon)
        {
            continue;
        }
        if home_canon.as_ref().is_some_and(|h| &canon_path == h) {
            continue;
        }
        let key = path_to_string(&canon_path);
        let title = row
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        unique
            .entry(key)
            .and_modify(|existing| {
                if existing.is_none() && title.is_some() {
                    *existing = title.clone();
                }
            })
            .or_insert(title);
    }

    let mut briefs = Vec::new();
    for (ws_path_str, maybe_title) in unique.into_iter().take(MAX_BRIEFS) {
        let ws_path = Path::new(&ws_path_str);
        let title = maybe_title.unwrap_or_else(|| {
            ws_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&ws_path_str)
                .to_string()
        });
        let purpose = match scan_skill_descriptions(ws_path).await {
            Some(skills) => Some(truncate_chars(&skills, MAX_PURPOSE_CHARS)),
            None => fallback_doc_purpose(ws_path)
                .await
                .map(|p| truncate_chars(&p, MAX_PURPOSE_CHARS)),
        };
        briefs.push(WorkspaceBrief {
            title,
            path: ws_path_str,
            purpose,
        });
    }
    briefs
}

fn clean_abs_path(raw: Option<&str>) -> Option<&str> {
    let s = raw?.trim();
    if s.is_empty() || s.contains('\0') || !Path::new(s).is_absolute() {
        return None;
    }
    Some(s)
}

fn normalize_match_dir(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let cleaned = path_to_string(&normalize_lexical(Path::new(trimmed)));
    if cleaned == "/" {
        return Some("/".to_string());
    }
    let stripped = cleaned.trim_end_matches('/');
    if stripped.is_empty() {
        Some("/".to_string())
    } else {
        Some(stripped.to_string())
    }
}

async fn sorted_dir_children(dir: &Path) -> Vec<PathBuf> {
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        entries.push(entry.path());
    }
    entries.sort();
    entries
}

/// Scan `<ws>/.dsh/skills/` up to 2 levels deep, following symlinked directories (fixes I8).
async fn scan_skill_descriptions(ws_path: &Path) -> Option<String> {
    let skills_dir = ws_path.join(".dsh").join("skills");
    let Ok(root_meta) = tokio::fs::metadata(&skills_dir).await else {
        return None;
    };
    if !root_meta.is_dir() {
        return None;
    }

    let mut visited: HashSet<PathBuf> = HashSet::new();
    if let Ok(canon_root) = tokio::fs::canonicalize(&skills_dir).await {
        visited.insert(canon_root);
    }

    let mut descriptions: Vec<String> = Vec::new();
    for level1 in sorted_dir_children(&skills_dir).await {
        if descriptions.len() >= MAX_SKILL_DESCRIPTIONS {
            break;
        }
        let Ok(m1) = tokio::fs::metadata(&level1).await else {
            continue;
        };
        if !m1.is_dir() {
            continue;
        }
        if let Ok(canon1) = tokio::fs::canonicalize(&level1).await
            && !visited.insert(canon1)
        {
            continue;
        }
        if let Some(desc) = read_skill_description(&level1.join("SKILL.md")).await {
            descriptions.push(truncate_chars(&desc, MAX_SINGLE_SKILL_CHARS));
            if descriptions.len() >= MAX_SKILL_DESCRIPTIONS {
                break;
            }
        }
        for level2 in sorted_dir_children(&level1).await {
            if descriptions.len() >= MAX_SKILL_DESCRIPTIONS {
                break;
            }
            let Ok(m2) = tokio::fs::metadata(&level2).await else {
                continue;
            };
            if !m2.is_dir() {
                continue;
            }
            if let Ok(canon2) = tokio::fs::canonicalize(&level2).await
                && !visited.insert(canon2)
            {
                continue;
            }
            if let Some(desc) = read_skill_description(&level2.join("SKILL.md")).await {
                descriptions.push(truncate_chars(&desc, MAX_SINGLE_SKILL_CHARS));
            }
        }
    }

    if descriptions.is_empty() {
        None
    } else {
        Some(descriptions.join("；"))
    }
}

async fn read_skill_description(path: &Path) -> Option<String> {
    let (head, truncated) = read_head_utf8(path, MAX_HEAD_BYTES).await?;
    parse_skill_frontmatter_description(&head, truncated)
}

async fn fallback_doc_purpose(ws_path: &Path) -> Option<String> {
    for name in ["AGENTS.md", "README.md"] {
        if let Some((head, _)) = read_head_utf8(&ws_path.join(name), MAX_HEAD_BYTES).await
            && let Some(para) = extract_first_paragraph(&head)
        {
            return Some(para);
        }
    }
    None
}

/// Read at most `max_bytes` from a file, trimming any trailing split UTF-8 codepoint.
async fn read_head_utf8(path: &Path, max_bytes: usize) -> Option<(String, bool)> {
    let file = tokio::fs::File::open(path).await.ok()?;
    let mut buf = Vec::with_capacity(max_bytes.min(MAX_HEAD_BYTES) + 1);
    file.take((max_bytes as u64) + 1)
        .read_to_end(&mut buf)
        .await
        .ok()?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    let text = match std::str::from_utf8(&buf) {
        Ok(s) => s.to_string(),
        Err(e) => {
            if e.error_len().is_none() {
                // Multi-byte UTF-8 sequence split at the max_bytes boundary.
                std::str::from_utf8(&buf[..e.valid_up_to()])
                    .unwrap_or("")
                    .to_string()
            } else {
                String::from_utf8_lossy(&buf).into_owned()
            }
        }
    };
    Some((text, truncated))
}

/// Strictly parse YAML frontmatter `description` (inline, quoted, or `>` / `|` block scalar).
fn parse_skill_frontmatter_description(content: &str, truncated: bool) -> Option<String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines = content.lines();
    let first = lines.next()?.trim_end();
    if first != "---" {
        return None;
    }

    let mut fm_lines: Vec<&str> = Vec::new();
    let mut closed = false;
    for line in lines {
        let trimmed_end = line.trim_end();
        if trimmed_end == "---" || trimmed_end == "..." {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    if !closed && !truncated {
        return None;
    }

    let mut idx = 0;
    while idx < fm_lines.len() {
        let line = fm_lines[idx];
        let Some(after_key) = line.strip_prefix("description:") else {
            idx += 1;
            continue;
        };
        let rest = after_key.trim();
        if is_block_scalar_header(rest) {
            let block = collect_indented_block(&fm_lines[idx + 1..]);
            let joined = collapse_whitespace(&block.join(" "));
            return if joined.is_empty() { None } else { Some(joined) };
        }
        if rest.is_empty() {
            let block = collect_indented_block(&fm_lines[idx + 1..]);
            let joined = collapse_whitespace(&block.join(" "));
            return if joined.is_empty() { None } else { Some(joined) };
        }
        if let Some(quoted) = parse_yaml_quoted(rest) {
            let cleaned = collapse_whitespace(&quoted);
            return if cleaned.is_empty() { None } else { Some(cleaned) };
        }
        let mut parts = vec![strip_yaml_inline_comment(rest).to_string()];
        // Plain YAML scalar may wrap onto indented continuation lines.
        for cont in &fm_lines[idx + 1..] {
            if cont.starts_with(' ') || cont.starts_with('\t') {
                let t = strip_yaml_inline_comment(cont.trim());
                if !t.is_empty() {
                    parts.push(t.to_string());
                }
            } else {
                break;
            }
        }
        let cleaned = collapse_whitespace(&parts.join(" "));
        return if cleaned.is_empty() { None } else { Some(cleaned) };
    }
    None
}

fn is_block_scalar_header(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first != '>' && first != '|' {
        return false;
    }
    let rest = chars.as_str();
    let header = match rest.find('#') {
        Some(pos) => {
            let before = &rest[..pos];
            if !before.is_empty() && !before.ends_with(char::is_whitespace) {
                return false;
            }
            before.trim()
        }
        None => rest.trim(),
    };
    header
        .chars()
        .all(|c| matches!(c, '-' | '+' | '1'..='9'))
}

fn collect_indented_block(lines: &[&str]) -> Vec<String> {
    let mut indent: Option<usize> = None;
    let mut out = Vec::new();
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        let spaces = line.bytes().take_while(|&b| b == b' ').count();
        if spaces == 0 {
            break;
        }
        let base = *indent.get_or_insert(spaces);
        if spaces < base {
            break;
        }
        let trimmed = line[base..].trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn parse_yaml_quoted(s: &str) -> Option<String> {
    if let Some(inner) = s.strip_prefix('"') {
        let mut out = String::new();
        let mut escaped = false;
        for c in inner.chars() {
            if escaped {
                match c {
                    'n' | 'r' | 't' => out.push(' '),
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    other => out.push(other),
                }
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                return Some(out);
            } else {
                out.push(c);
            }
        }
        return Some(out);
    }
    if let Some(inner) = s.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = inner.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    chars.next();
                    out.push('\'');
                } else {
                    return Some(out);
                }
            } else {
                out.push(c);
            }
        }
        return Some(out);
    }
    None
}

fn strip_yaml_inline_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            return s[..i].trim_end();
        }
    }
    s.trim_end()
}

fn extract_first_paragraph(content: &str) -> Option<String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let all_lines: Vec<&str> = content.lines().collect();
    let mut idx = 0;
    if all_lines.first().is_some_and(|l| l.trim_end() == "---")
        && let Some(rel_end) = all_lines[1..]
            .iter()
            .position(|l| matches!(l.trim_end(), "---" | "..."))
    {
        idx = rel_end + 2;
    }

    let mut in_fence = false;
    let mut in_comment = false;
    let mut para: Vec<&str> = Vec::new();
    for &raw_line in &all_lines[idx..] {
        let line = raw_line.trim();
        if in_comment {
            if line.contains("-->") {
                in_comment = false;
            }
            continue;
        }
        if line.starts_with("<!--") {
            if !line.contains("-->") {
                in_comment = true;
            }
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if line.starts_with("```") || line.starts_with("~~~") {
            in_fence = !in_fence;
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if in_fence {
            continue;
        }
        if line.is_empty() {
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if is_markdown_heading(line) || is_horizontal_rule(line) {
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if para.is_empty()
            && (line.starts_with("![") || line.starts_with("[![") || line.starts_with('<'))
        {
            continue;
        }
        let cleaned = line.trim_start_matches('>').trim();
        if !cleaned.is_empty() {
            para.push(cleaned);
        }
    }

    let joined = collapse_whitespace(&para.join(" "));
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn is_markdown_heading(line: &str) -> bool {
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return false;
    }
    line.len() == hashes || line.as_bytes()[hashes].is_ascii_whitespace()
}

fn is_horizontal_rule(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.len() >= 3
        && (compact.chars().all(|c| c == '-')
            || compact.chars().all(|c| c == '*')
            || compact.chars().all(|c| c == '_'))
}

fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::Builder;

    /// Create a temp directory outside /tmp so collect_workspace_briefs does not filter it out.
    fn non_tmp_tempdir() -> tempfile::TempDir {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&base).unwrap();
        Builder::new().prefix("tm-ws-test-").tempdir_in(&base).unwrap()
    }

    #[tokio::test]
    async fn build_context_filters_null_empty_invalid_paths_and_resolves_cwd() {
        // Use /tmp so the temp dir is outside any enclosing git repository.
        let tmp = Builder::new().prefix("tm-ctx-test-").tempdir_in("/tmp").unwrap();
        let repo = PathBuf::from(git::ensure_project_repo(&tmp.path().join("repo")).await.unwrap());
        let rows = vec![
            RawWorkspaceRow { path: None, title: Some("null".into()) },
            RawWorkspaceRow { path: Some(String::new()), title: Some("empty".into()) },
            RawWorkspaceRow { path: Some("   ".into()), title: Some("blank".into()) },
            RawWorkspaceRow { path: Some("relative/path".into()), title: Some("rel".into()) },
            RawWorkspaceRow { path: Some("/bad\0path".into()), title: Some("nul".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&repo)), title: Some("Main Repo".into()) },
        ];

        // session_cwd = None falls back to first valid absolute workspace.
        let ctx = build_context(None, &rows, Path::new("/")).await;
        assert_eq!(ctx.workspaces.len(), 1);
        assert_eq!(ctx.workspaces[0].title, "Main Repo");
        assert_eq!(ctx.current_dir, path_to_string(&repo));
        assert_eq!(ctx.repo_root.as_deref(), Some(ctx.current_dir.as_str()));
        assert_eq!(ctx.worktrees.len(), 1);
        assert!(ctx.worktrees[0].is_current);

        // No valid workspace falls back to process_cwd.
        let fallback = tmp.path().join("fallback");
        fs::create_dir_all(&fallback).unwrap();
        let ctx2 = build_context(Some("relative"), &rows[..5], &fallback).await;
        assert!(ctx2.workspaces.is_empty());
        assert_eq!(ctx2.current_dir, path_to_string(&fs::canonicalize(&fallback).unwrap()));
    }

    #[test]
    fn conversations_for_rejects_root_normalizes_trailing_slash_and_sorts_desc() {
        let sessions = vec![
            RawSessionRow {
                id: "session-11111111-aaaa".into(),
                cwd: Some("/work/proj/".into()),
                created_at: Some(100),
                origin: Some("web".into()),
            },
            RawSessionRow {
                id: "session-22222222-bbbb".into(),
                cwd: Some("/work/proj/sub/dir".into()),
                created_at: Some(300),
                origin: None,
            },
            RawSessionRow {
                id: "session-33333333-cccc".into(),
                cwd: Some("/work/proj-other".into()),
                created_at: Some(500),
                origin: None,
            },
            RawSessionRow {
                id: "plainid12345".into(),
                cwd: Some("/work/proj".into()),
                created_at: Some(200),
                origin: None,
            },
        ];

        // Root '/' must never wildcard-match all sessions (I10).
        assert!(conversations_for("/", &sessions).is_empty());
        assert!(conversations_for("///", &sessions).is_empty());
        assert!(conversations_for("", &sessions).is_empty());

        let matched = conversations_for("/work/proj/", &sessions);
        assert_eq!(matched.len(), 3);
        assert_eq!(matched[0].id, "session-22222222-bbbb");
        assert_eq!(matched[0].short_id, "22222222");
        assert_eq!(matched[1].id, "plainid12345");
        assert_eq!(matched[1].short_id, "plainid1");
        assert_eq!(matched[2].id, "session-11111111-aaaa");
    }

    #[tokio::test]
    async fn collect_workspace_briefs_follows_symlinks_parses_yaml_blocks_and_filters() {
        let tmp = non_tmp_tempdir();
        let root = tmp.path();
        let state_dir = root.join("state");
        let state_sub = state_dir.join("console");
        let fake_home = root.join("home");
        fs::create_dir_all(&state_sub).unwrap();
        fs::create_dir_all(&fake_home).unwrap();

        // Project A: symlinked skill directory with YAML '>' folded and '|' literal blocks (I8).
        let proj_a = root.join("a-skills");
        let skills_a = proj_a.join(".dsh/skills");
        fs::create_dir_all(&skills_a).unwrap();
        let ext_skill = root.join("external-skill");
        fs::create_dir_all(&ext_skill).unwrap();
        fs::write(
            ext_skill.join("SKILL.md"),
            "---\nname: sym\ndescription: >-\n  Folded symlink skill\n  trigger words.\n---\nBody\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&ext_skill, skills_a.join("01-sym")).unwrap();
        let nested_skill = skills_a.join("02-group/child");
        fs::create_dir_all(&nested_skill).unwrap();
        fs::write(
            nested_skill.join("SKILL.md"),
            "---\nname: lit\ndescription: |\n  Literal block line 1\n  line 2\n---\nBody\n",
        )
        .unwrap();

        // Project B: no skills -> falls back to AGENTS.md first paragraph, truncated to 240 chars.
        let proj_b = root.join("b-agents");
        fs::create_dir_all(&proj_b).unwrap();
        let long_para = "中".repeat(260);
        fs::write(
            proj_b.join("AGENTS.md"),
            format!("# Title\n\n{long_para}\n\n## Second\nIgnored\n"),
        )
        .unwrap();

        // Project C: no skills, no AGENTS.md -> falls back to README.md first paragraph.
        let proj_c = root.join("c-readme");
        fs::create_dir_all(&proj_c).unwrap();
        fs::write(
            proj_c.join("README.md"),
            "# Proj C\n\n[![ci](x.svg)](y)\n\nHello from\nREADME paragraph.\n\nNext section.\n",
        )
        .unwrap();

        // Project D: bare directory (no skills, no docs) -> purpose is None.
        let proj_d = root.join("d-bare");
        fs::create_dir_all(&proj_d).unwrap();

        // /tmp/* directory MUST be filtered out (I9); explicitly allocate under /tmp regardless of $TMPDIR.
        let tmp_sub = Builder::new().prefix("tm-tmp-filter-").tempdir_in("/tmp").unwrap();

        let input = vec![
            RawWorkspaceRow { path: Some(path_to_string(&proj_d)), title: Some("Bare".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&proj_b)), title: Some("B".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&proj_a)), title: Some("A".into()) },
            // Duplicate of proj_a must be deduplicated.
            RawWorkspaceRow { path: Some(path_to_string(&proj_a)), title: Some("A-dup".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&proj_c)), title: None },
            // Filtered entries:
            RawWorkspaceRow { path: None, title: Some("none".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&state_dir)), title: Some("state".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&state_sub)), title: Some("state-sub".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&fake_home)), title: Some("home".into()) },
            RawWorkspaceRow { path: Some("/tmp".into()), title: Some("tmp".into()) },
            RawWorkspaceRow { path: Some(path_to_string(tmp_sub.path())), title: Some("tmp-sub".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&root.join("missing"))), title: Some("missing".into()) },
        ];

        let briefs = collect_workspace_briefs(&input, &state_dir, Some(&fake_home)).await;
        assert_eq!(briefs.len(), 4);
        // Deterministically sorted by path (a-skills, b-agents, c-readme, d-bare).
        assert_eq!(briefs[0].title, "A");
        let p0 = briefs[0].purpose.as_deref().unwrap();
        assert!(p0.contains("Folded symlink skill trigger words."), "got {p0:?}");
        assert!(p0.contains("Literal block line 1 line 2"), "got {p0:?}");

        assert_eq!(briefs[1].title, "B");
        assert_eq!(briefs[1].purpose.as_deref().unwrap().chars().count(), 240);

        assert_eq!(briefs[2].title, "c-readme");
        assert_eq!(briefs[2].purpose.as_deref(), Some("Hello from README paragraph."));

        assert_eq!(briefs[3].title, "Bare");
        assert_eq!(briefs[3].purpose, None);
    }

    #[test]
    fn frontmatter_parser_rejects_body_description_and_handles_quotes() {
        assert_eq!(
            parse_skill_frontmatter_description("# Heading\ndescription: fake\n", false),
            None
        );
        assert_eq!(
            parse_skill_frontmatter_description("---\nname: x\n---\ndescription: body\n", false),
            None
        );
        assert_eq!(
            parse_skill_frontmatter_description(
                "---\nname: x\nmetadata:\n  description: nested\n---\n",
                false
            ),
            None
        );
        assert_eq!(
            parse_skill_frontmatter_description(
                "---\ndescription: \"quoted: # kept\"\n---\n",
                false
            ),
            Some("quoted: # kept".into())
        );
        assert_eq!(
            parse_skill_frontmatter_description(
                "---\ndescription: plain value # comment\n---\n",
                false
            ),
            Some("plain value".into())
        );
    }

    #[tokio::test]
    async fn collect_workspace_briefs_caps_at_20_entries() {
        let tmp = non_tmp_tempdir();
        let mut rows = Vec::new();
        for i in 0..25 {
            let dir = tmp.path().join(format!("ws-{i:02}"));
            fs::create_dir_all(&dir).unwrap();
            rows.push(RawWorkspaceRow {
                path: Some(path_to_string(&dir)),
                title: Some(format!("W{i:02}")),
            });
        }
        let briefs = collect_workspace_briefs(&rows, &tmp.path().join("state"), None).await;
        assert_eq!(briefs.len(), 20);
        assert_eq!(briefs[0].title, "W00");
        assert_eq!(briefs[19].title, "W19");
    }

    #[tokio::test]
    async fn collect_workspace_briefs_keeps_home_subdir_and_state_sibling_and_handles_2048b_utf8_and_cycles() {
        let tmp = non_tmp_tempdir();
        let root = tmp.path();
        let state_dir = root.join("state");
        let state_sibling = root.join("state-other");
        let fake_home = root.join("home");
        let home_child = fake_home.join("my-project");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&state_sibling).unwrap();
        fs::create_dir_all(&home_child).unwrap();

        // Symlink cycle inside .dsh/skills must not hang or duplicate, and 2048B boundary split on Chinese must stay valid UTF-8.
        let skills = home_child.join(".dsh/skills");
        let sk = skills.join("big");
        fs::create_dir_all(&sk).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&skills, skills.join("loop")).unwrap();
        let body_pad = "汉".repeat(1000);
        fs::write(
            sk.join("SKILL.md"),
            format!("---\nname: big\ndescription: 中文技能描述\n---\n{body_pad}\n"),
        )
        .unwrap();

        let rows = vec![
            RawWorkspaceRow { path: Some(path_to_string(&state_dir)), title: Some("state".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&state_sibling)), title: Some("sibling".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&fake_home)), title: Some("home".into()) },
            RawWorkspaceRow { path: Some(path_to_string(&home_child)), title: Some("proj".into()) },
        ];
        let briefs = collect_workspace_briefs(&rows, &state_dir, Some(&fake_home)).await;
        assert_eq!(briefs.len(), 2);
        assert_eq!(briefs[0].title, "proj");
        assert_eq!(briefs[0].purpose.as_deref(), Some("中文技能描述"));
        assert_eq!(briefs[1].title, "sibling");
    }
}
