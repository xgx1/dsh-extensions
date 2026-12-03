use crate::models::{ErrorCode, OrchestratorError, Result, WorktreeRow};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOutput {
    pub ahead_commits: u64,
    pub dirty_lines: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PorcelainWorktree {
    path: String,
    branch: Option<String>,
    is_bare: bool,
    is_prunable: bool,
}

/// Run git without trimming stdout (preserves leading porcelain status markers).
pub async fn git_raw(
    cwd: &Path,
    args: &[&str],
    timeout_secs: u64,
) -> std::result::Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn git {}: {e}", args.join(" ")))?;
    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| format!("git {} timed out after {timeout_secs}s", args.join(" ")))?
        .map_err(|e| format!("git {} io error: {e}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("exit status {}", output.status)
        };
        Err(format!("git {} failed: {detail}", args.join(" ")))
    }
}

pub async fn git_trimmed(
    cwd: &Path,
    args: &[&str],
    timeout_secs: u64,
) -> std::result::Result<String, String> {
    git_raw(cwd, args, timeout_secs)
        .await
        .map(|s| s.trim().to_string())
}

pub async fn find_repo_root(dir: &Path) -> Option<String> {
    let raw = git_trimmed(dir, &["rev-parse", "--show-toplevel"], 10)
        .await
        .ok()?;
    if raw.is_empty() {
        return None;
    }
    Some(path_to_string(&canonicalize_best_effort(Path::new(&raw)).await))
}

pub async fn git_root_of(dir: &Path) -> String {
    if let Some(root) = find_repo_root(dir).await {
        return root;
    }
    path_to_string(&canonicalize_best_effort(dir).await)
}

pub async fn list_worktrees(repo_root: &Path, current_dir: &Path) -> Vec<WorktreeRow> {
    let Ok(raw) = git_raw(repo_root, &["worktree", "list", "--porcelain", "-z"], 15).await else {
        return Vec::new();
    };
    let canon_current = canonicalize_best_effort(current_dir).await;
    let mut resolved: Vec<(PathBuf, Option<String>)> = Vec::new();
    for entry in parse_worktree_porcelain_z(&raw) {
        if entry.is_bare || entry.is_prunable {
            continue;
        }
        let canon_wt = canonicalize_best_effort(Path::new(&entry.path)).await;
        resolved.push((canon_wt, entry.branch));
    }
    // Pick the deepest worktree containing current_dir so nested worktrees never double-match.
    let best_idx = resolved
        .iter()
        .enumerate()
        .filter(|(_, (wt, _))| canon_current.starts_with(wt))
        .max_by_key(|(_, (wt, _))| wt.as_os_str().len())
        .map(|(i, _)| i);
    resolved
        .into_iter()
        .enumerate()
        .map(|(i, (wt, branch))| WorktreeRow {
            path: path_to_string(&wt),
            branch,
            is_current: best_idx == Some(i),
        })
        .collect()
}

pub async fn main_worktree_of(dir: &Path) -> Option<String> {
    let raw = git_raw(dir, &["worktree", "list", "--porcelain", "-z"], 10)
        .await
        .ok()?;
    let first = parse_worktree_porcelain_z(&raw)
        .into_iter()
        .find(|e| !e.is_bare)?;
    Some(path_to_string(&canonicalize_best_effort(Path::new(&first.path)).await))
}

pub async fn is_registered_worktree(repo_root: &Path, candidate: &Path) -> bool {
    let Ok(raw) = git_raw(repo_root, &["worktree", "list", "--porcelain", "-z"], 15).await else {
        return false;
    };
    let canon_candidate = canonicalize_best_effort(candidate).await;
    for entry in parse_worktree_porcelain_z(&raw) {
        if entry.is_bare || entry.is_prunable {
            continue;
        }
        let canon_wt = canonicalize_best_effort(Path::new(&entry.path)).await;
        if canon_wt == canon_candidate {
            return true;
        }
    }
    false
}

pub async fn validate_branch_name(branch: &str) -> Result<String> {
    if branch.is_empty()
        || branch.chars().any(char::is_whitespace)
        || branch.starts_with('-')
        || branch.contains('\0')
    {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("invalid branch name: {branch:?}"),
        ));
    }
    let cwd = std::env::temp_dir();
    let checked = git_trimmed(&cwd, &["check-ref-format", "--branch", branch], 10)
        .await
        .map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("invalid git branch name {branch:?}: {e}"),
            )
        })?;
    if checked != branch {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("branch name {branch:?} is not canonical (normalized to {checked:?})"),
        ));
    }
    Ok(checked)
}

pub fn branch_dir_name(branch: &str) -> String {
    let mut cleaned = String::with_capacity(branch.len());
    let mut prev_replaced = false;
    for ch in branch.chars() {
        let allowed = ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-');
        if allowed {
            cleaned.push(ch);
            prev_replaced = false;
        } else if !prev_replaced {
            cleaned.push('-');
            prev_replaced = true;
        }
    }
    let trimmed = cleaned.trim_matches('-');
    let unsafe_special = trimmed.is_empty() || trimmed == "." || trimmed == "..";
    if !unsafe_special && trimmed == branch {
        return trimmed.to_string();
    }
    let hash = short_sha256_6(branch);
    let base = if unsafe_special { "worktree" } else { trimmed };
    format!("{base}-{hash}")
}

pub async fn add_worktree(repo_root: &Path, target: &Path, branch: &str) -> Result<()> {
    let valid_branch = validate_branch_name(branch).await?;
    if tokio::fs::symlink_metadata(target).await.is_ok() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("worktree target already exists: {}", target.display()),
        ));
    }
    let target_str = path_to_string(target);
    git_raw(
        repo_root,
        &["worktree", "add", "-b", &valid_branch, "--", &target_str],
        60,
    )
    .await
    .map_err(|e| OrchestratorError::new(ErrorCode::CreationFailed, e))?;
    Ok(())
}

pub async fn remove_worktree_best_effort(
    repo_root: &Path,
    target: &Path,
    branch: Option<&str>,
) {
    let target_str = path_to_string(target);
    let _ = git_raw(
        repo_root,
        &["worktree", "remove", "--force", "--", &target_str],
        30,
    )
    .await;
    let canon_repo = canonicalize_best_effort(repo_root).await;
    let canon_target = canonicalize_best_effort(target).await;
    if canon_target != canon_repo
        && canon_target.parent().is_some()
        && tokio::fs::symlink_metadata(target).await.is_ok()
    {
        let _ = tokio::fs::remove_dir_all(target).await;
    }
    let _ = git_raw(repo_root, &["worktree", "prune"], 15).await;
    if let Some(b) = branch
        && !b.is_empty()
        && !b.starts_with('-')
        && !b.chars().any(char::is_whitespace)
    {
        let _ = git_raw(repo_root, &["branch", "-D", "--", b], 15).await;
    }
}

pub async fn ensure_project_repo(dir: &Path) -> Result<String> {
    match tokio::fs::metadata(dir).await {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("path exists and is not a directory: {}", dir.display()),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            tokio::fs::create_dir_all(dir).await.map_err(|err| {
                let code = match err.kind() {
                    std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotADirectory => {
                        ErrorCode::InvalidInput
                    }
                    _ => ErrorCode::InternalError,
                };
                OrchestratorError::new(
                    code,
                    format!("failed to create project directory {}: {err}", dir.display()),
                )
            })?;
        }
        Err(e) => {
            let code = if e.kind() == std::io::ErrorKind::NotADirectory {
                ErrorCode::InvalidInput
            } else {
                ErrorCode::InternalError
            };
            return Err(OrchestratorError::new(
                code,
                format!("failed to inspect project directory {}: {e}", dir.display()),
            ));
        }
    }
    let canonical_dir = path_to_string(&canonicalize_best_effort(dir).await);
    // Never create a nested git repo inside an existing repository (fixes C8).
    if find_repo_root(Path::new(&canonical_dir)).await.is_some() {
        return Ok(canonical_dir);
    }
    let dir_path = Path::new(&canonical_dir);
    git_raw(dir_path, &["init", "-q"], 30)
        .await
        .map_err(|e| OrchestratorError::new(ErrorCode::InternalError, e))?;
    git_raw(
        dir_path,
        &[
            "-c",
            "user.name=dsh-task-manager",
            "-c",
            "user.email=task-manager@local",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "init: project skeleton",
        ],
        30,
    )
    .await
    .map_err(|e| OrchestratorError::new(ErrorCode::InternalError, e))?;
    Ok(canonical_dir)
}

pub async fn merge_task_branch(
    project_root: Option<&Path>,
    task_dir: &Path,
    branch: &str,
) -> MergeOutcome {
    if branch.is_empty() {
        return MergeOutcome::default();
    }
    let valid_branch = match validate_branch_name(branch).await {
        Ok(b) => b,
        Err(e) => {
            return MergeOutcome {
                merge_commit: None,
                merge_error: Some(e.message),
            };
        }
    };
    let main_dir = match main_worktree_of(task_dir).await {
        Some(p) => PathBuf::from(p),
        None => match project_root {
            Some(p) => p.to_path_buf(),
            None => return MergeOutcome::default(),
        },
    };
    let merged_list = match git_raw(
        &main_dir,
        &["branch", "--merged", "HEAD", "--format=%(refname:short)"],
        15,
    )
    .await
    {
        Ok(out) => out,
        Err(e) => {
            return MergeOutcome {
                merge_commit: None,
                merge_error: Some(e),
            };
        }
    };
    if merged_list.lines().any(|line| line.trim() == valid_branch) {
        return MergeOutcome::default();
    }
    let merge_res = git_raw(
        &main_dir,
        &[
            "-c",
            "user.name=dsh-task-manager",
            "-c",
            "user.email=task-manager@local",
            "-c",
            "commit.gpgsign=false",
            "merge",
            "--no-ff",
            "--no-edit",
            "--",
            &valid_branch,
        ],
        60,
    )
    .await;
    match merge_res {
        Ok(_) => {
            let commit = git_trimmed(&main_dir, &["rev-parse", "--short", "HEAD"], 10)
                .await
                .ok()
                .filter(|s| !s.is_empty());
            MergeOutcome {
                merge_commit: commit,
                merge_error: None,
            }
        }
        Err(err) => {
            let _ = git_raw(&main_dir, &["merge", "--abort"], 15).await;
            MergeOutcome {
                merge_commit: None,
                merge_error: Some(err),
            }
        }
    }
}

pub async fn worktree_has_output(dir: &Path, branch: Option<&str>) -> WorktreeOutput {
    let dirty_lines = git_raw(dir, &["status", "--porcelain"], 15)
        .await
        .map(|s| s.lines().filter(|l| !l.is_empty()).count())
        .unwrap_or(0);
    let ahead_commits = match branch.filter(|b| !b.is_empty()) {
        Some(b) => {
            if validate_branch_name(b).await.is_ok() {
                let base_dir = main_worktree_of(dir)
                    .await
                    .map(PathBuf::from)
                    .unwrap_or_else(|| dir.to_path_buf());
                let range = format!("HEAD..{b}");
                git_trimmed(&base_dir, &["rev-list", "--count", &range], 15)
                    .await
                    .ok()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0)
            } else {
                0
            }
        }
        None => git_trimmed(dir, &["rev-list", "--count", "@{u}..HEAD"], 15)
            .await
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0),
    };
    WorktreeOutput {
        ahead_commits,
        dirty_lines,
    }
}

pub async fn is_clean_worktree(dir: &Path) -> bool {
    git_raw(dir, &["status", "--porcelain"], 15)
        .await
        .map(|s| s.lines().all(|l| l.is_empty()))
        .unwrap_or(false)
}

fn parse_worktree_porcelain_z(raw: &str) -> Vec<PorcelainWorktree> {
    let mut out = Vec::new();
    let mut pending: Option<PorcelainWorktree> = None;
    let flush = |pending: &mut Option<PorcelainWorktree>, out: &mut Vec<PorcelainWorktree>| {
        if let Some(item) = pending.take()
            && !item.path.is_empty()
        {
            out.push(item);
        }
    };
    for token in raw.split('\0') {
        if token.is_empty() {
            flush(&mut pending, &mut out);
        } else if let Some(path) = token.strip_prefix("worktree ") {
            flush(&mut pending, &mut out);
            pending = Some(PorcelainWorktree {
                path: path.to_string(),
                branch: None,
                is_bare: false,
                is_prunable: false,
            });
        } else if let Some(entry) = pending.as_mut() {
            if let Some(branch) = token.strip_prefix("branch ") {
                let short = branch.strip_prefix("refs/heads/").unwrap_or(branch);
                entry.branch = Some(short.to_string());
            } else if token == "detached" {
                entry.branch = None;
            } else if token == "bare" {
                entry.is_bare = true;
            } else if token == "prunable" || token.starts_with("prunable ") {
                entry.is_prunable = true;
            }
        }
    }
    flush(&mut pending, &mut out);
    out
}

fn short_sha256_6(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(&digest[..3])
}

pub(crate) fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub(crate) fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                let can_pop = matches!(out.components().next_back(), Some(Component::Normal(_)));
                if can_pop {
                    out.pop();
                } else if !out.is_absolute() {
                    out.push("..");
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

pub(crate) async fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = tokio::fs::canonicalize(path).await {
        return canon;
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    };
    let cleaned = normalize_lexical(&abs);
    let mut tail = Vec::new();
    let mut probe = cleaned.as_path();
    while let Some(parent) = probe.parent() {
        if let Some(name) = probe.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(canon_parent) = tokio::fs::canonicalize(parent).await {
            let mut joined = canon_parent;
            for seg in tail.into_iter().rev() {
                joined.push(seg);
            }
            return joined;
        }
        probe = parent;
    }
    cleaned
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    async fn commit_file(repo: &Path, name: &str, content: &str, msg: &str) {
        fs::write(repo.join(name), content).unwrap();
        git_raw(repo, &["add", name], 15).await.unwrap();
        git_raw(
            repo,
            &[
                "-c",
                "user.name=tester",
                "-c",
                "user.email=tester@local",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                msg,
            ],
            15,
        )
        .await
        .unwrap();
    }

    #[test]
    fn branch_dir_name_avoids_collisions_on_lossy_sanitization() {
        assert_eq!(branch_dir_name("feat-a"), "feat-a");
        let slash = branch_dir_name("feat/a");
        let colon = branch_dir_name("feat:a");
        assert!(slash.starts_with("feat-a-"));
        assert_eq!(slash.len(), "feat-a-".len() + 6);
        assert_ne!(slash, "feat-a");
        assert_ne!(slash, colon);
        assert!(branch_dir_name("///").starts_with("worktree-"));
        assert!(branch_dir_name("..").starts_with("worktree-"));
    }

    #[test]
    fn parse_porcelain_z_filters_bare_and_prunable_and_handles_spaces() {
        let raw = concat!(
            "worktree /tmp/my repo\0HEAD 111\0branch refs/heads/main\0\0",
            "worktree /tmp/bare.git\0bare\0\0",
            "worktree /tmp/stale\0HEAD 222\0branch refs/heads/old\0prunable gitdir missing\0\0",
            "worktree /tmp/detached\0HEAD 333\0detached\0\0"
        );
        let parsed = parse_worktree_porcelain_z(raw);
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].path, "/tmp/my repo");
        assert_eq!(parsed[0].branch.as_deref(), Some("main"));
        assert!(parsed[1].is_bare);
        assert!(parsed[2].is_prunable);
        assert_eq!(parsed[3].branch, None);
    }

    #[tokio::test]
    async fn validate_branch_name_rejects_empty_spaces_dash_and_invalid_refs() {
        assert!(validate_branch_name("feat/ok-1.2_3").await.is_ok());
        for bad in ["", "   ", "feat space", " feat", "-b", "--exec=id", "a..b", "a/"] {
            let err = validate_branch_name(bad).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "expected invalid for {bad:?}");
        }
    }

    #[tokio::test]
    async fn ensure_project_repo_never_nests_init_and_rejects_regular_file() {
        let tmp = TempDir::new().unwrap();
        let file = tmp.path().join("not-a-dir");
        fs::write(&file, "hi").unwrap();
        let err = ensure_project_repo(&file).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        let proj = tmp.path().join("repo");
        let created = ensure_project_repo(&proj).await.unwrap();
        assert!(Path::new(&created).join(".git").exists());

        // Existing or new subdirectory inside the repo MUST NOT get a nested .git (C8).
        let sub = Path::new(&created).join("packages/sub");
        let sub_res = ensure_project_repo(&sub).await.unwrap();
        assert_eq!(sub_res, path_to_string(&fs::canonicalize(&sub).unwrap()));
        assert!(!Path::new(&sub_res).join(".git").exists());
        assert_eq!(find_repo_root(Path::new(&sub_res)).await.as_deref(), Some(created.as_str()));
    }

    #[tokio::test]
    async fn git_raw_preserves_leading_space_and_worktree_lifecycle_works() {
        let tmp = TempDir::new().unwrap();
        let repo = PathBuf::from(ensure_project_repo(&tmp.path().join("main")).await.unwrap());
        commit_file(&repo, "a.txt", "v1\n", "add a").await;

        // Modify tracked file without staging: git status --porcelain begins with a leading space " M a.txt".
        fs::write(repo.join("a.txt"), "v2\n").unwrap();
        let porcelain = git_raw(&repo, &["status", "--porcelain"], 10).await.unwrap();
        assert!(porcelain.starts_with(" M a.txt"), "got {porcelain:?}");
        assert!(!is_clean_worktree(&repo).await);

        // CWD mode (branch = None) detects dirty lines (I2).
        let cwd_out = worktree_has_output(&repo, None).await;
        assert_eq!(cwd_out.dirty_lines, 1);

        // Restore clean state before worktree tests.
        git_raw(&repo, &["checkout", "--", "a.txt"], 10).await.unwrap();
        assert!(is_clean_worktree(&repo).await);

        let wt_dir = tmp.path().join("main-wt");
        let wt_prefix_dir = tmp.path().join("main-wt-extra");
        add_worktree(&repo, &wt_dir, "task/one").await.unwrap();

        // Exact path matching: prefix twin must NOT match (I2).
        assert!(is_registered_worktree(&repo, &wt_dir).await);
        assert!(!is_registered_worktree(&repo, &wt_prefix_dir).await);
        assert_eq!(main_worktree_of(&wt_dir).await.as_deref(), Some(path_to_string(&repo).as_str()));

        // list_worktrees marks only the matching worktree as current.
        let rows = list_worktrees(&repo, &wt_dir).await;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().filter(|r| r.is_current).count(), 1);
        assert!(rows.iter().any(|r| r.branch.as_deref() == Some("task/one") && r.is_current));

        // Worktree commit + dirty detection.
        commit_file(&wt_dir, "b.txt", "from wt\n", "wt work").await;
        fs::write(wt_dir.join("untracked.txt"), "x").unwrap();
        let wt_out = worktree_has_output(&wt_dir, Some("task/one")).await;
        assert_eq!(wt_out.ahead_commits, 1);
        assert_eq!(wt_out.dirty_lines, 1);

        // Merge into main worktree and verify idempotency.
        let merged = merge_task_branch(None, &wt_dir, "task/one").await;
        assert!(merged.merge_error.is_none(), "err: {:?}", merged.merge_error);
        assert!(merged.merge_commit.is_some());
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "from wt\n");

        let again = merge_task_branch(None, &wt_dir, "task/one").await;
        assert_eq!(again, MergeOutcome::default());

        // Rollback removal cleans up worktree and branch.
        remove_worktree_best_effort(&repo, &wt_dir, Some("task/one")).await;
        assert!(!wt_dir.exists());
        assert!(!is_registered_worktree(&repo, &wt_dir).await);
    }

    #[tokio::test]
    async fn merge_conflict_aborts_cleanly_and_reports_error() {
        let tmp = TempDir::new().unwrap();
        let repo = PathBuf::from(ensure_project_repo(&tmp.path().join("conflict")).await.unwrap());
        commit_file(&repo, "shared.txt", "base\n", "base").await;

        let wt_dir = tmp.path().join("conflict-wt");
        add_worktree(&repo, &wt_dir, "task/conflict").await.unwrap();

        commit_file(&repo, "shared.txt", "main-side\n", "main change").await;
        commit_file(&wt_dir, "shared.txt", "branch-side\n", "branch change").await;

        let outcome = merge_task_branch(Some(&repo), &wt_dir, "task/conflict").await;
        assert!(outcome.merge_commit.is_none());
        assert!(outcome.merge_error.is_some());
        // Main worktree must be aborted back to a clean state.
        assert!(is_clean_worktree(&repo).await);
        assert_eq!(fs::read_to_string(repo.join("shared.txt")).unwrap(), "main-side\n");
    }

    #[tokio::test]
    async fn git_root_of_falls_back_to_canonical_dir_outside_git() {
        let tmp = TempDir::new().unwrap();
        let plain = tmp.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        let root = git_root_of(&plain).await;
        assert_eq!(root, path_to_string(&fs::canonicalize(&plain).unwrap()));
        assert!(find_repo_root(&plain).await.is_none());
    }

    #[tokio::test]
    async fn prunable_worktree_filtered_and_merged_match_is_exact_line() {
        let tmp = TempDir::new().unwrap();
        let repo = PathBuf::from(ensure_project_repo(&tmp.path().join("repo")).await.unwrap());
        commit_file(&repo, "base.txt", "0\n", "base").await;

        // Existing target directory must be rejected by add_worktree.
        let existing = tmp.path().join("already-exists");
        fs::create_dir_all(&existing).unwrap();
        let err = add_worktree(&repo, &existing, "task/reject").await.unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        // Branch 'feat-2' merged must NOT cause prefix branch 'feat' to be treated as merged.
        let wt_long = tmp.path().join("wt-long");
        let wt_short = tmp.path().join("wt-short");
        add_worktree(&repo, &wt_long, "feat-2").await.unwrap();
        commit_file(&wt_long, "long.txt", "long\n", "long").await;
        let m_long = merge_task_branch(Some(&repo), &wt_long, "feat-2").await;
        assert!(m_long.merge_commit.is_some());

        add_worktree(&repo, &wt_short, "feat").await.unwrap();
        commit_file(&wt_short, "short.txt", "short\n", "short").await;
        // Subdirectory inside linked worktree marks only that worktree current.
        let sub = wt_short.join("nested/dir");
        fs::create_dir_all(&sub).unwrap();
        let rows = list_worktrees(&repo, &sub).await;
        assert_eq!(rows.iter().filter(|r| r.is_current).count(), 1);
        assert!(rows.iter().any(|r| r.branch.as_deref() == Some("feat") && r.is_current));

        let m_short = merge_task_branch(Some(&repo), &wt_short, "feat").await;
        assert!(m_short.merge_commit.is_some(), "feat must merge even though feat-2 is merged");
        assert_eq!(fs::read_to_string(repo.join("short.txt")).unwrap(), "short\n");

        // Deleting worktree directory on disk makes git mark it prunable; list & is_registered must skip it.
        fs::remove_dir_all(&wt_long).unwrap();
        assert!(!is_registered_worktree(&repo, &wt_long).await);
        let after_prune_check = list_worktrees(&repo, &repo).await;
        assert!(!after_prune_check.iter().any(|r| r.path == path_to_string(&wt_long)));
    }
}
