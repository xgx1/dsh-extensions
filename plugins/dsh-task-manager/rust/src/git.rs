//! Safe git repository and worktree helpers (ZERO automatic git merge per ADR-0017).

use crate::models::{ErrorCode, MergeExecuteResult, MergePreviewResult, OrchestratorError, Result};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tokio::process::Command;

/// Lexically normalize a path without touching disk.
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

pub async fn git_output(
    cwd: &Path,
    args: &[&str],
    timeout_secs: u64,
) -> std::result::Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd).args(args);
    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| format!("git {:?} timed out after {timeout_secs}s", args))?
        .map_err(|e| format!("failed to spawn git: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Resolve the enclosing git repository root; falls back to the normalized directory itself.
pub async fn git_root_of(dir: &Path) -> String {
    let norm = normalize_lexical(dir);
    if !norm.is_dir() {
        return norm.to_string_lossy().to_string();
    }
    match git_output(&norm, &["rev-parse", "--show-toplevel"], 10).await {
        Ok(root) if !root.is_empty() => normalize_lexical(Path::new(&root))
            .to_string_lossy()
            .to_string(),
        _ => norm.to_string_lossy().to_string(),
    }
}

/// Check whether `dir` is inside a git repository.
pub async fn is_git_repo(dir: &Path) -> bool {
    dir.is_dir()
        && git_output(dir, &["rev-parse", "--show-toplevel"], 10)
            .await
            .is_ok()
}

/// Ensure a directory exists (creates it if missing, rejects existing regular files).
pub async fn ensure_project_dir(dir: &Path) -> Result<String> {
    let norm = normalize_lexical(dir);
    if let Ok(meta) = tokio::fs::metadata(&norm).await {
        if !meta.is_dir() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("{} is a file, not a directory", norm.display()),
            ));
        }
        return Ok(norm.to_string_lossy().to_string());
    }
    tokio::fs::create_dir_all(&norm).await.map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("failed to create project directory {}: {e}", norm.display()),
        )
    })?;
    Ok(norm.to_string_lossy().to_string())
}

/// Validate a branch name via `git check-ref-format --branch`.
pub async fn validate_branch_name(repo_root: &Path, branch: &str) -> Result<()> {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "invalid worktree branch name",
        ));
    }
    git_output(repo_root, &["check-ref-format", "--branch", trimmed], 10)
        .await
        .map(|_| ())
        .map_err(|e| {
            OrchestratorError::new(ErrorCode::InvalidInput, format!("invalid branch name: {e}"))
        })
}

/// Create an isolated git worktree + new branch under `<state_dir>/worktrees/<task_short>`.
pub async fn create_worktree(repo_root: &Path, worktree_dir: &Path, branch: &str) -> Result<()> {
    if !is_git_repo(repo_root).await {
        return Err(OrchestratorError::new(
            ErrorCode::NotGitRepo,
            format!(
                "{} is not a git repository; use cwd mode instead",
                repo_root.display()
            ),
        ));
    }
    validate_branch_name(repo_root, branch).await?;
    if let Some(parent) = worktree_dir.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| {
            OrchestratorError::new(
                ErrorCode::WorktreeFailed,
                format!(
                    "failed to prepare worktree parent {}: {e}",
                    parent.display()
                ),
            )
        })?;
    }
    let target = worktree_dir.to_string_lossy().to_string();
    let _ = git_output(repo_root, &["worktree", "prune"], 10).await;
    let branch_ref = format!("refs/heads/{branch}");
    let branch_exists = git_output(
        repo_root,
        &["show-ref", "--verify", "--quiet", &branch_ref],
        10,
    )
    .await
    .is_ok();
    let add_res = if branch_exists {
        git_output(repo_root, &["worktree", "add", &target, branch], 30).await
    } else {
        git_output(repo_root, &["worktree", "add", "-b", branch, &target], 30).await
    };
    add_res.map(|_| ()).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::WorktreeFailed,
            format!("git worktree add failed: {e}"),
        )
    })
}

/// Best-effort rollback / cleanup of a worktree and its branch.
pub async fn remove_worktree(repo_root: &Path, worktree_dir: &Path, branch: Option<&str>) {
    let target = worktree_dir.to_string_lossy().to_string();
    let _ = git_output(repo_root, &["worktree", "remove", "--force", &target], 20).await;
    let _ = tokio::fs::remove_dir_all(worktree_dir).await;
    if let Some(b) = branch {
        let _ = git_output(repo_root, &["branch", "-D", b], 15).await;
    }
}

/// Compact git status + diff stat summary for handoff briefs (best-effort, capped).
pub async fn diff_summary(dir: &Path) -> Option<String> {
    if !is_git_repo(dir).await {
        return None;
    }
    let status = git_output(dir, &["status", "--short"], 10)
        .await
        .unwrap_or_default();
    let diff = match git_output(dir, &["diff", "--stat", "HEAD"], 10).await {
        Ok(s) => s,
        Err(_) => git_output(dir, &["diff", "--stat"], 10)
            .await
            .unwrap_or_default(),
    };
    let mut parts = Vec::new();
    if !status.trim().is_empty() {
        let capped: String = status.lines().take(40).collect::<Vec<_>>().join(
            "
",
        );
        parts.push(format!(
            "git status:
{capped}"
        ));
    }
    if !diff.trim().is_empty() {
        let capped: String = diff.lines().take(40).collect::<Vec<_>>().join(
            "
",
        );
        parts.push(format!(
            "git diff --stat:
{capped}"
        ));
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join(
        "

",
    );
    Some(joined.chars().take(3500).collect())
}

/// Resolve current HEAD branch name in repo_root (fallback "HEAD").
pub async fn current_branch(repo_root: &Path) -> String {
    git_output(repo_root, &["rev-parse", "--abbrev-ref", "HEAD"], 10)
        .await
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "HEAD".into())
}

/// Pure read-only conflict pre-check + diff summary using `git merge-tree --write-tree`.
/// Does NOT modify working tree, index, or refs.
pub async fn merge_preview(
    repo_root: &Path,
    task_id: &str,
    branch: &str,
    worktree_path: Option<String>,
) -> Result<MergePreviewResult> {
    if !is_git_repo(repo_root).await {
        return Err(OrchestratorError::new(
            ErrorCode::NotGitRepo,
            format!("{} is not a git repository", repo_root.display()),
        ));
    }
    validate_branch_name(repo_root, branch).await?;
    let target_branch = current_branch(repo_root).await;

    // Verify branch ref exists
    git_output(repo_root, &["rev-parse", "--verify", branch], 10)
        .await
        .map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("branch {branch} not found: {e}"),
            )
        })?;

    let diff_stat = git_output(
        repo_root,
        &["diff", "--stat", &format!("HEAD...{branch}")],
        15,
    )
    .await
    .unwrap_or_default();
    let commits: Vec<String> = git_output(
        repo_root,
        &["log", "--oneline", &format!("HEAD..{branch}")],
        15,
    )
    .await
    .unwrap_or_default()
    .lines()
    .map(str::trim)
    .filter(|l| !l.is_empty())
    .take(50)
    .map(ToString::to_string)
    .collect();

    // Run git merge-tree --write-tree --name-only HEAD <branch> (git >= 2.38, zero working-tree mutation).
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_root)
        .args(["merge-tree", "--write-tree", "--name-only", "HEAD", branch]);
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| OrchestratorError::new(ErrorCode::WorktreeFailed, "git merge-tree timed out"))?
        .map_err(|e| {
            OrchestratorError::new(
                ErrorCode::WorktreeFailed,
                format!("failed to run git merge-tree: {e}"),
            )
        })?;

    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let can_merge_cleanly = out.status.success();
    let mut conflicts = Vec::new();
    if !can_merge_cleanly {
        for line in stdout.lines().skip(1) {
            let trimmed = line.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("CONFLICT")
                || trimmed.starts_with("Auto-merging")
            {
                if trimmed.starts_with("CONFLICT") {
                    conflicts.push(trimmed.to_string());
                }
                continue;
            }
            if !conflicts.iter().any(|c| c == trimmed) {
                conflicts.push(trimmed.to_string());
            }
        }
        if conflicts.is_empty() && !stderr.trim().is_empty() {
            conflicts.push(stderr.trim().to_string());
        }
    }

    Ok(MergePreviewResult {
        task_id: task_id.to_string(),
        project: repo_root.to_string_lossy().to_string(),
        branch: branch.to_string(),
        target_branch,
        can_merge_cleanly,
        conflicts,
        diff_stat,
        commits,
        worktree_path,
    })
}

/// Explicit HUMAN-ONLY merge & worktree/branch cleanup (invoked strictly from user click).
/// Never called automatically by scheduler or AI tools.
pub async fn human_merge_and_cleanup(
    repo_root: &Path,
    task_id: &str,
    worktree_dir: Option<&Path>,
    branch: &str,
) -> Result<MergeExecuteResult> {
    let preview = merge_preview(
        repo_root,
        task_id,
        branch,
        worktree_dir.map(|p| p.to_string_lossy().to_string()),
    )
    .await?;
    if !preview.can_merge_cleanly {
        return Err(OrchestratorError::new(
            ErrorCode::MergeConflict,
            format!(
                "merge conflict detected between {} and {}: {}",
                preview.target_branch,
                branch,
                preview.conflicts.join("; ")
            ),
        ));
    }

    let merge_msg = format!("Merge worktree branch '{branch}' for task {task_id} (human-approved)");
    if let Err(err) = git_output(
        repo_root,
        &["merge", "--no-ff", "-m", &merge_msg, branch],
        30,
    )
    .await
    {
        let _ = git_output(repo_root, &["merge", "--abort"], 15).await;
        return Err(OrchestratorError::new(
            ErrorCode::MergeConflict,
            format!("git merge failed and was aborted cleanly: {err}"),
        ));
    }

    let merge_commit = git_output(repo_root, &["rev-parse", "HEAD"], 10).await.ok();
    let mut worktree_removed = false;
    if let Some(wt) = worktree_dir {
        let target = wt.to_string_lossy().to_string();
        if git_output(repo_root, &["worktree", "remove", "--force", &target], 20)
            .await
            .is_ok()
            || tokio::fs::remove_dir_all(wt).await.is_ok()
        {
            worktree_removed = true;
        }
    }
    let branch_deleted = git_output(repo_root, &["branch", "-d", branch], 15)
        .await
        .is_ok()
        || git_output(repo_root, &["branch", "-D", branch], 15)
            .await
            .is_ok();

    Ok(MergeExecuteResult {
        ok: true,
        task_id: task_id.to_string(),
        branch: branch.to_string(),
        target_branch: preview.target_branch,
        merge_commit,
        worktree_removed,
        branch_deleted,
        message: format!("已人工确认合入分支 {branch} 并清理隔离环境"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    async fn init_repo(dir: &Path) {
        git_output(dir, &["init", "-b", "main"], 15).await.unwrap();
        git_output(dir, &["config", "user.email", "test@example.com"], 10)
            .await
            .unwrap();
        git_output(dir, &["config", "user.name", "Test"], 10)
            .await
            .unwrap();
        tokio::fs::write(dir.join("README.md"), "hi\n")
            .await
            .unwrap();
        git_output(dir, &["add", "README.md"], 10).await.unwrap();
        git_output(dir, &["commit", "-m", "init"], 15)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn worktree_create_and_remove_works_and_rejects_non_repo() {
        let non_repo = TempDir::new().unwrap();
        let wt_parent = TempDir::new().unwrap();
        let err = create_worktree(non_repo.path(), &wt_parent.path().join("wt1"), "task/abc")
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::NotGitRepo);

        let repo = TempDir::new().unwrap();
        init_repo(repo.path()).await;
        assert_eq!(
            git_root_of(repo.path()).await,
            repo.path().canonicalize().unwrap().to_string_lossy()
        );

        let wt = wt_parent.path().join("wt-ok");
        create_worktree(repo.path(), &wt, "task/demo")
            .await
            .unwrap();
        assert!(wt.join("README.md").is_file());

        remove_worktree(repo.path(), &wt, Some("task/demo")).await;
        assert!(!wt.exists());
    }

    #[tokio::test]
    async fn rejects_flag_like_branch_name() {
        let repo = TempDir::new().unwrap();
        init_repo(repo.path()).await;
        let wt_parent = TempDir::new().unwrap();
        let err = create_worktree(repo.path(), &wt_parent.path().join("wt"), "--evil")
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }
}
