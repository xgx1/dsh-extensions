//! Workspace list filtering (excludes task-manager's own internal console/worktrees dirs).

use crate::git::normalize_lexical;
use crate::models::{ContextInfo, WorkspaceBrief};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawWorkspace {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

pub fn build_context_info(
    raw_workspaces: &[RawWorkspace],
    state_dir: &Path,
    process_cwd: &Path,
) -> ContextInfo {
    let state_norm = normalize_lexical(state_dir);
    let state_str = state_norm.to_string_lossy().to_string();
    let mut seen = HashSet::new();
    let mut workspaces = Vec::new();

    for row in raw_workspaces {
        let Some(raw_path) = row.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let norm = normalize_lexical(Path::new(raw_path));
        let path_str = norm.to_string_lossy().to_string();
        if path_str == state_str || path_str.starts_with(&format!("{state_str}/")) {
            continue;
        }
        if !seen.insert(path_str.clone()) {
            continue;
        }
        let title = row
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                norm.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| path_str.clone())
            });
        workspaces.push(WorkspaceBrief {
            title,
            path: path_str,
        });
    }

    let default_directory = workspaces
        .first()
        .map(|w| w.path.clone())
        .unwrap_or_else(|| normalize_lexical(process_cwd).to_string_lossy().to_string());

    ContextInfo {
        default_directory,
        workspaces,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_internal_console_seats_and_dedups() {
        let raw = vec![
            RawWorkspace {
                path: Some("/home/sx/.dsh/task-manager/console".into()),
                title: Some("console".into()),
            },
            RawWorkspace {
                path: Some("/mnt/Storage/projects-legacy/MyAI".into()),
                title: None,
            },
            RawWorkspace {
                path: Some("/mnt/Storage/projects-legacy/MyAI/".into()),
                title: Some("MyAI".into()),
            },
            RawWorkspace {
                path: None,
                title: Some("broken".into()),
            },
        ];
        let ctx = build_context_info(
            &raw,
            Path::new("/home/sx/.dsh/task-manager"),
            Path::new("/tmp"),
        );
        assert_eq!(ctx.default_directory, "/mnt/Storage/projects-legacy/MyAI");
        assert_eq!(ctx.workspaces.len(), 1);
        assert_eq!(ctx.workspaces[0].title, "MyAI");
    }
}
