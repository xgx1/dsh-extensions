//! DSH CSS parser and dual-theme (Light + Dark) 100% visual-token coverage auditor.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::palette::{all_tokens, dark_token_value, light_token_value};

/// DSH stylesheets whose Light and Dark visual declarations must be 100% covered.
pub const REQUIRED_SHEETS: &[&str] = &[
    "design-platform.css",
    "shiki.css",
    "onboarding.css",
    "gradient-shadow-text.css",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CssProperty {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CssBlock {
    pub selector: String,
    pub props: Vec<CssProperty>,
}

/// Structured output of a dual-theme DSH coverage audit.
#[derive(Debug, Clone, Serialize)]
pub struct CoverageReport {
    pub styles_dir: String,
    pub sheets_checked: usize,
    pub declared_repo_tokens: usize,
    pub dark_declarations_checked: usize,
    pub light_declarations_checked: usize,
    pub unknown_tokens: Vec<String>,
    pub uncovered_dark_tokens: Vec<String>,
    pub uncovered_light_tokens: Vec<String>,
}

#[derive(Debug)]
pub enum CoverageError {
    StylesDirNotFound(PathBuf),
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    MissingDarkBlock {
        sheet: String,
    },
    MissingLightBlock {
        sheet: String,
    },
    AuditFailed(Box<CoverageReport>),
}

impl fmt::Display for CoverageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StylesDirNotFound(root) => write!(
                f,
                "DSH ui-theme styles directory (containing design-platform.css) not found under {}",
                root.display()
            ),
            Self::Io { path, source } => write!(f, "failed to read {}: {source}", path.display()),
            Self::MissingDarkBlock { sheet } => {
                write!(f, "no body[data-ds-dark-theme] block found in {sheet}")
            }
            Self::MissingLightBlock { sheet } => {
                write!(f, "no light body/:root block found in {sheet}")
            }
            Self::AuditFailed(report) => {
                if !report.unknown_tokens.is_empty() {
                    writeln!(
                        f,
                        "Unknown tokens not declared in DSH ui-theme: {}",
                        report.unknown_tokens.join(", ")
                    )?;
                }
                if !report.uncovered_dark_tokens.is_empty() {
                    writeln!(
                        f,
                        "Uncovered dark-theme tokens:\n{}",
                        report.uncovered_dark_tokens.join("\n")
                    )?;
                }
                if !report.uncovered_light_tokens.is_empty() {
                    writeln!(
                        f,
                        "Uncovered light-theme tokens:\n{}",
                        report.uncovered_light_tokens.join("\n")
                    )?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for CoverageError {}

pub fn resolve_styles_dir(client_root: &Path) -> Option<PathBuf> {
    let candidates = [
        client_root.to_path_buf(),
        client_root.join("ui-theme/src/styles"),
        client_root.join("packages/client/ui-theme/src/styles"),
    ];
    candidates
        .into_iter()
        .find(|dir| dir.join("design-platform.css").is_file())
}

pub fn strip_css_comments(css: &str) -> String {
    let bytes = css.as_bytes();
    let mut out = String::with_capacity(css.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            if i + 1 < bytes.len() {
                i += 2;
            } else {
                break;
            }
        } else {
            let ch = css[i..].chars().next().expect("valid utf-8 boundary");
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn normalize_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_css_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

fn parse_properties(body: &str) -> Vec<CssProperty> {
    let mut props = Vec::new();
    for decl in body.split(';') {
        let trimmed = decl.trim();
        if !trimmed.starts_with("--") {
            continue;
        }
        let Some((raw_name, raw_val)) = trimmed.split_once(':') else {
            continue;
        };
        let name = raw_name.trim();
        let value = raw_val.trim();
        if name.len() > 2 && name[2..].bytes().all(is_css_ident_char) && !value.is_empty() {
            props.push(CssProperty {
                name: name.to_owned(),
                value: value.to_owned(),
            });
        }
    }
    props
}

pub fn parse_css_blocks(css: &str) -> Vec<CssBlock> {
    let clean = strip_css_comments(css);
    let bytes = clean.as_bytes();
    let mut blocks = Vec::new();
    let mut sel_start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                let raw_selector = &clean[sel_start..i];
                let body_start = i + 1;
                let mut j = body_start;
                let mut nested = false;
                while j < bytes.len() {
                    if bytes[j] == b'{' {
                        nested = true;
                        break;
                    }
                    if bytes[j] == b'}' {
                        break;
                    }
                    j += 1;
                }
                if !nested && j < bytes.len() && bytes[j] == b'}' {
                    let selector = normalize_whitespace(raw_selector);
                    if !selector.is_empty() {
                        let props = parse_properties(&clean[body_start..j]);
                        blocks.push(CssBlock { selector, props });
                    }
                    sel_start = j + 1;
                    i = j + 1;
                } else {
                    sel_start = body_start;
                    i = body_start;
                }
            }
            b'}' => {
                sel_start = i + 1;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    blocks
}

pub fn extract_var_refs(value: &str) -> Vec<&str> {
    let mut refs = Vec::new();
    let mut rest = value;
    while let Some(pos) = rest.find("var(") {
        let after = &rest[pos + 4..];
        let trimmed = after.trim_start();
        if let Some(after_dashes) = trimmed.strip_prefix("--") {
            let ident_len = after_dashes
                .bytes()
                .take_while(|&b| is_css_ident_char(b))
                .count();
            if ident_len > 0 {
                let name = &trimmed[..2 + ident_len];
                let trailing = trimmed[2 + ident_len..].trim_start();
                if trailing.starts_with(')') || trailing.starts_with(',') {
                    refs.push(name);
                }
            }
        }
        rest = after;
    }
    refs
}

fn is_non_theme_typography(name: &str) -> bool {
    name.starts_with("--dsw-font-")
        || name.starts_with("--dsh-content-font")
        || name.starts_with("--dsh-code-font")
}

fn is_covered(
    name: &str,
    lookup: fn(&str) -> Option<&'static str>,
    aliases: &BTreeMap<String, String>,
    seen: &mut HashSet<String>,
) -> bool {
    if lookup(name).is_some() {
        return true;
    }
    if !seen.insert(name.to_owned()) {
        return false;
    }
    let Some(expr) = aliases.get(name) else {
        return false;
    };
    let refs = extract_var_refs(expr);
    !refs.is_empty() && refs.iter().all(|r| is_covered(r, lookup, aliases, seen))
}

fn is_light_selector(sel: &str) -> bool {
    !sel.contains("data-ds-dark-theme")
        && (sel == "body" || sel == ":root" || sel == "html[data-platform='darwin'] body")
}

/// Audit 100% coverage of BOTH Dark and Light visual tokens across all four core DSH sheets.
pub fn verify_dsh_coverage(client_root: &Path) -> Result<CoverageReport, CoverageError> {
    let styles_dir = resolve_styles_dir(client_root)
        .ok_or_else(|| CoverageError::StylesDirNotFound(client_root.to_path_buf()))?;

    let mut declared_in_repo = BTreeSet::new();
    let entries = fs::read_dir(&styles_dir).map_err(|source| CoverageError::Io {
        path: styles_dir.clone(),
        source,
    })?;
    for entry in entries {
        let entry = entry.map_err(|source| CoverageError::Io {
            path: styles_dir.clone(),
            source,
        })?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("css") {
            continue;
        }
        let css = fs::read_to_string(&path).map_err(|source| CoverageError::Io { path, source })?;
        for block in parse_css_blocks(&css) {
            for prop in block.props {
                declared_in_repo.insert(prop.name);
            }
        }
    }

    let unknown_tokens: Vec<String> = all_tokens()
        .iter()
        .filter(|t| !declared_in_repo.contains(t.name))
        .map(|t| t.name.to_owned())
        .collect();

    let mut dark_aliases: BTreeMap<String, String> = BTreeMap::new();
    let mut dark_decls: Vec<(&str, String, CssProperty)> = Vec::new();
    let mut light_aliases: BTreeMap<String, String> = BTreeMap::new();
    let mut light_decls: Vec<(&str, String, CssProperty)> = Vec::new();

    for &sheet in REQUIRED_SHEETS {
        let path = styles_dir.join(sheet);
        let css = fs::read_to_string(&path).map_err(|source| CoverageError::Io { path, source })?;
        let blocks = parse_css_blocks(&css);
        let mut found_dark = false;
        let mut found_light = false;

        for block in blocks {
            if block.selector.contains("body[data-ds-dark-theme]") {
                found_dark = true;
                for prop in block.props {
                    if prop.name.starts_with("--dsw-static-") || is_non_theme_typography(&prop.name)
                    {
                        continue;
                    }
                    dark_aliases.insert(prop.name.clone(), prop.value.clone());
                    dark_decls.push((sheet, block.selector.clone(), prop));
                }
            } else if is_light_selector(&block.selector) {
                found_light = true;
                for prop in block.props {
                    if prop.name.starts_with("--dsw-static-") || is_non_theme_typography(&prop.name)
                    {
                        continue;
                    }
                    light_aliases.insert(prop.name.clone(), prop.value.clone());
                    light_decls.push((sheet, block.selector.clone(), prop));
                }
            }
        }
        if !found_dark {
            return Err(CoverageError::MissingDarkBlock {
                sheet: sheet.to_owned(),
            });
        }
        if !found_light {
            return Err(CoverageError::MissingLightBlock {
                sheet: sheet.to_owned(),
            });
        }
    }

    let check_decls = |decls: &[(&str, String, CssProperty)],
                       aliases: &BTreeMap<String, String>,
                       lookup: fn(&str) -> Option<&'static str>|
     -> Vec<String> {
        let mut uncovered = Vec::new();
        for (sheet, selector, prop) in decls {
            if lookup(&prop.name).is_some() {
                continue;
            }
            let refs = extract_var_refs(&prop.value);
            let covered = !refs.is_empty()
                && refs
                    .iter()
                    .all(|r| is_covered(r, lookup, aliases, &mut HashSet::new()));
            if !covered {
                uncovered.push(format!(
                    "{sheet} ({selector}): {} -> {}",
                    prop.name, prop.value
                ));
            }
        }
        uncovered
    };

    let uncovered_dark_tokens = check_decls(&dark_decls, &dark_aliases, dark_token_value);
    let uncovered_light_tokens = check_decls(&light_decls, &light_aliases, light_token_value);

    let report = CoverageReport {
        styles_dir: styles_dir.display().to_string(),
        sheets_checked: REQUIRED_SHEETS.len(),
        declared_repo_tokens: declared_in_repo.len(),
        dark_declarations_checked: dark_decls.len(),
        light_declarations_checked: light_decls.len(),
        unknown_tokens,
        uncovered_dark_tokens,
        uncovered_light_tokens,
    };

    if report.unknown_tokens.is_empty()
        && report.uncovered_dark_tokens.is_empty()
        && report.uncovered_light_tokens.is_empty()
    {
        Ok(report)
    } else {
        Err(CoverageError::AuditFailed(Box::new(report)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("dsh-dracula-cov-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_base_sheets(dir: &Path, extra_dp: &str) {
        let mut dp = String::from(":root {\n");
        for tok in all_tokens() {
            dp.push_str(&format!("  {}: {};\n", tok.name, tok.light));
        }
        dp.push_str("}\n");
        dp.push_str(extra_dp);
        fs::write(dir.join("design-platform.css"), &dp).unwrap();
        for sheet in ["shiki.css", "onboarding.css", "gradient-shadow-text.css"] {
            fs::write(dir.join(sheet), "body { --dsw-alias-bg-base: var(--dsw-alias-bg-base); }\nbody[data-ds-dark-theme] { --dsw-alias-bg-base: var(--dsw-alias-bg-base); }").unwrap();
        }
    }

    #[test]
    fn strips_comments_and_parses_blocks_and_var_refs() {
        let css = "/* top */ body[data-ds-dark-theme] { /* inner */ --a: var(--b); --c: linear-gradient(var(--d), var(--e, transparent)); }";
        let blocks = parse_css_blocks(css);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].selector, "body[data-ds-dark-theme]");
        assert_eq!(blocks[0].props.len(), 2);
        assert_eq!(extract_var_refs(&blocks[0].props[0].value), vec!["--b"]);
        assert_eq!(
            extract_var_refs(&blocks[0].props[1].value),
            vec!["--d", "--e"]
        );
    }

    #[test]
    fn detects_uncovered_dark_and_light_tokens_in_synthetic_fixture() {
        let dir = unique_tmp_dir("uncovered");
        write_base_sheets(
            &dir,
            "body { --dsw-uncovered-light: inherit; }\nbody[data-ds-dark-theme] { --dsw-uncovered-dark: inherit; }\n",
        );
        let err = verify_dsh_coverage(&dir).unwrap_err();
        match err {
            CoverageError::AuditFailed(report) => {
                assert!(report.unknown_tokens.is_empty());
                assert_eq!(report.uncovered_dark_tokens.len(), 1);
                assert_eq!(report.uncovered_light_tokens.len(), 1);
            }
            other => panic!("expected AuditFailed, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn passes_transitive_alias_coverage_in_synthetic_fixture() {
        let dir = unique_tmp_dir("transitive");
        write_base_sheets(
            &dir,
            "body { --dsw-indirect: var(--dsw-alias-bg-base); }\nbody[data-ds-dark-theme] { --dsw-indirect: var(--dsw-alias-bg-base); --dsw-indirect-2: var(--dsw-indirect); }\n",
        );
        let report = verify_dsh_coverage(&dir).expect("transitive var() refs should be covered");
        assert_eq!(report.sheets_checked, 4);
        assert!(report.unknown_tokens.is_empty());
        assert!(report.uncovered_dark_tokens.is_empty());
        assert!(report.uncovered_light_tokens.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_unknown_tokens_and_cyclic_var_aliases() {
        let dir = unique_tmp_dir("cycle-unknown");
        fs::write(
            dir.join("design-platform.css"),
            "body { --cycle-a: var(--cycle-b); --cycle-b: var(--cycle-a); }\nbody[data-ds-dark-theme] { --cycle-a: var(--cycle-b); --cycle-b: var(--cycle-a); }",
        ).unwrap();
        for sheet in ["shiki.css", "onboarding.css", "gradient-shadow-text.css"] {
            fs::write(dir.join(sheet), "body { --dsw-alias-bg-base: inherit; }\nbody[data-ds-dark-theme] { --dsw-alias-bg-base: inherit; }").unwrap();
        }
        let err = verify_dsh_coverage(&dir).unwrap_err();
        match err {
            CoverageError::AuditFailed(report) => {
                assert!(!report.unknown_tokens.is_empty());
                assert_eq!(report.uncovered_dark_tokens.len(), 2);
                assert_eq!(report.uncovered_light_tokens.len(), 2);
            }
            other => panic!("expected AuditFailed, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn real_dsh_repo_dual_coverage_passes_when_present() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let candidates = [
            manifest_dir.join("../../../../deepseek-harness-dev/packages/client"),
            manifest_dir.join("../../../../deepseek-harness/packages/client"),
        ];
        if let Some(root) = candidates
            .into_iter()
            .find(|p| resolve_styles_dir(p).is_some())
        {
            let report =
                verify_dsh_coverage(&root).expect("real DSH dark+light coverage must be 100%");
            assert_eq!(report.sheets_checked, 4);
            assert!(report.dark_declarations_checked > 150);
            assert!(report.light_declarations_checked > 150);
            assert!(report.unknown_tokens.is_empty());
            assert!(report.uncovered_dark_tokens.is_empty());
            assert!(report.uncovered_light_tokens.is_empty());
        }
    }
}
