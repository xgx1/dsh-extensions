//! Exact WCAG 2.1 sRGB relative-luminance contrast engine and ramp-monotonicity verifier.

use std::collections::HashSet;
use std::fmt;

use serde::Serialize;

use crate::coverage::parse_css_blocks;
use crate::palette::{SURFACE_STYLE, all_tokens, token_value};

/// WCAG 2.1 AA minimum contrast ratio for normal text.
pub const WCAG_AA_TEXT: f64 = 4.5;
/// WCAG 2.1 AAA minimum contrast ratio for normal text.
pub const WCAG_AAA_TEXT: f64 = 7.0;
/// WCAG 2.1 AA minimum contrast ratio for UI components and graphical objects.
pub const WCAG_AA_UI: f64 = 3.0;

/// Parsed sRGB color in 0..=255 channel space with alpha in 0..=1.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

/// Error parsing a CSS color literal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ColorParseError(pub String);

impl fmt::Display for ColorParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "unsupported color format: {}", self.0)
    }
}

impl std::error::Error for ColorParseError {}

/// Parse `#rrggbb`, `rgb(r, g, b)`, or `rgba(r, g, b, a)`.
pub fn parse_color(input: &str) -> Result<Rgba, ColorParseError> {
    let s = input.trim();
    if let Some(hex) = s.strip_prefix('#') {
        if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            let r = u8::from_str_radix(&hex[0..2], 16).map_err(|_| ColorParseError(s.to_owned()))?;
            let g = u8::from_str_radix(&hex[2..4], 16).map_err(|_| ColorParseError(s.to_owned()))?;
            let b = u8::from_str_radix(&hex[4..6], 16).map_err(|_| ColorParseError(s.to_owned()))?;
            return Ok(Rgba {
                r: f64::from(r),
                g: f64::from(g),
                b: f64::from(b),
                a: 1.0,
            });
        }
        return Err(ColorParseError(s.to_owned()));
    }

    let lower = s.to_ascii_lowercase();
    let (inner, expect_alpha) = if let Some(rest) = lower.strip_prefix("rgba(") {
        (rest.strip_suffix(')').ok_or_else(|| ColorParseError(s.to_owned()))?, true)
    } else if let Some(rest) = lower.strip_prefix("rgb(") {
        (rest.strip_suffix(')').ok_or_else(|| ColorParseError(s.to_owned()))?, false)
    } else {
        return Err(ColorParseError(s.to_owned()));
    };

    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    let valid_len = if expect_alpha { parts.len() == 4 || parts.len() == 3 } else { parts.len() == 3 };
    if !valid_len {
        return Err(ColorParseError(s.to_owned()));
    }

    let parse_channel = |part: &str| -> Result<f64, ColorParseError> {
        let v: f64 = part.parse().map_err(|_| ColorParseError(s.to_owned()))?;
        if !v.is_finite() || !(0.0..=255.0).contains(&v) {
            return Err(ColorParseError(s.to_owned()));
        }
        Ok(v)
    };
    let r = parse_channel(parts[0])?;
    let g = parse_channel(parts[1])?;
    let b = parse_channel(parts[2])?;
    let a = if let Some(alpha_str) = parts.get(3) {
        let v: f64 = alpha_str.parse().map_err(|_| ColorParseError(s.to_owned()))?;
        if !v.is_finite() || !(0.0..=1.0).contains(&v) {
            return Err(ColorParseError(s.to_owned()));
        }
        v
    } else {
        1.0
    };

    Ok(Rgba { r, g, b, a })
}

/// Porter-Duff source-over alpha compositing of `fg` over `bg`.
pub fn composite_over(fg: Rgba, bg: Rgba) -> Rgba {
    let out_a = fg.a + bg.a * (1.0 - fg.a);
    if out_a <= 0.0 {
        return Rgba { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };
    }
    Rgba {
        r: (fg.r * fg.a + bg.r * bg.a * (1.0 - fg.a)) / out_a,
        g: (fg.g * fg.a + bg.g * bg.a * (1.0 - fg.a)) / out_a,
        b: (fg.b * fg.a + bg.b * bg.a * (1.0 - fg.a)) / out_a,
        a: out_a,
    }
}

/// Linearize one 8-bit sRGB channel per WCAG 2.1 (IEC 61966-2-1 threshold 0.04045).
pub fn srgb_channel(v: f64) -> f64 {
    let c = v / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// WCAG 2.1 relative luminance `L` in `0.0..=1.0`.
pub fn relative_luminance(color: Rgba) -> f64 {
    0.2126 * srgb_channel(color.r) + 0.7152 * srgb_channel(color.g) + 0.0722 * srgb_channel(color.b)
}

/// WCAG 2.1 contrast ratio between `fg` and `bg`, compositing translucent `fg` over `bg`.
pub fn contrast_ratio_rgba(fg: Rgba, bg: Rgba) -> f64 {
    let eff_fg = if fg.a < 1.0 { composite_over(fg, bg) } else { fg };
    let l1 = relative_luminance(eff_fg);
    let l2 = relative_luminance(bg);
    (l1.max(l2) + 0.05) / (l1.min(l2) + 0.05)
}

/// Parse CSS colors and compute WCAG 2.1 contrast ratio.
pub fn contrast_ratio(fg_str: &str, bg_str: &str) -> Result<f64, ColorParseError> {
    let bg = parse_color(bg_str)?;
    let fg = parse_color(fg_str)?;
    Ok(contrast_ratio_rgba(fg, bg))
}

/// Category of a WCAG contrast check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum PairKind {
    Text,
    Ui,
}

/// Evaluated contrast result for one foreground/background pair.
#[derive(Debug, Clone, Serialize)]
pub struct PairResult {
    pub label: &'static str,
    pub kind: PairKind,
    pub fg: String,
    pub bg: String,
    pub ratio: f64,
    pub min_ratio: f64,
    pub pass_aa: bool,
    pub pass_aaa: bool,
}

/// Summary of all verified WCAG 2.1 contrast pairs.
#[derive(Debug, Clone, Serialize)]
pub struct WcagReport {
    pub results: Vec<PairResult>,
    pub text_pairs: usize,
    pub text_aa_passed: usize,
    pub text_aaa_passed: usize,
    pub ui_pairs: usize,
    pub ui_aa_passed: usize,
}

/// Summary of surface elevation, static ramp, and dark-surface style invariants.
#[derive(Debug, Clone, Serialize)]
pub struct RampReport {
    pub token_count: usize,
    pub surface_ladder_steps: usize,
    pub bluish_ramp_steps: usize,
    pub neutral_ramp_steps: usize,
    pub surface_style_rules: usize,
}

fn require_token(name: &str, failures: &mut Vec<String>) -> Option<&'static str> {
    match token_value(name) {
        Some(v) => Some(v),
        None => {
            failures.push(format!("missing required token: {name}"));
            None
        }
    }
}

fn format_rgb(c: Rgba) -> String {
    format!("rgb({}, {}, {})", c.r.round() as u8, c.g.round() as u8, c.b.round() as u8)
}

/// Verify all 57 Dracula text (48 pairs >= 4.5:1 AA) and UI (9 pairs >= 3.0:1 AA) contrast pairs.
pub fn verify_wcag() -> Result<WcagReport, Vec<String>> {
    let mut failures = Vec::new();

    let tok = |name: &str, failures: &mut Vec<String>| -> String {
        require_token(name, failures).unwrap_or_default().to_owned()
    };

    let deep = tok("--dsw-specific-sidebar-fill", &mut failures);
    let base = tok("--dsw-alias-bg-base", &mut failures);
    let l1 = tok("--dsw-alias-bg-layer-1", &mut failures);
    let l2 = tok("--dsw-alias-bg-layer-2", &mut failures);
    let toast = tok("--dsw-static-neutral-bluish-750", &mut failures);
    let sel = tok("--dsw-alias-bg-multi-select", &mut failures);

    let selection_bg = match (parse_color("rgba(189, 147, 249, 0.34)"), parse_color(&base)) {
        (Ok(overlay), Ok(base_c)) => format_rgb(composite_over(overlay, base_c)),
        _ => {
            failures.push("failed to composite selection surface over base".to_owned());
            String::new()
        }
    };

    let border_l3 = tok("--dsw-alias-border-l3", &mut failures);
    let switch_off_track = match (parse_color(&border_l3), parse_color(&l2)) {
        (Ok(overlay), Ok(l2_c)) => format_rgb(composite_over(overlay, l2_c)),
        _ => {
            failures.push("failed to composite switch off track (border-l3 over L2)".to_owned());
            String::new()
        }
    };

    let text_pairs: Vec<(&'static str, String, String)> = vec![
        // Primary, secondary, tertiary, caption, dimmed text across base / L1 / L2
        ("label-primary on base", tok("--dsw-alias-label-primary", &mut failures), base.clone()),
        ("label-primary on L2", tok("--dsw-alias-label-primary", &mut failures), l2.clone()),
        ("label-primary-dimmed on L2", tok("--dsw-alias-label-primary-dimmed", &mut failures), l2.clone()),
        ("label-secondary on L2", tok("--dsw-alias-label-secondary", &mut failures), l2.clone()),
        ("label-tertiary on base", tok("--dsw-alias-label-tertiary", &mut failures), base.clone()),
        ("label-tertiary on L1", tok("--dsw-alias-label-tertiary", &mut failures), l1.clone()),
        ("label-tertiary on L2", tok("--dsw-alias-label-tertiary", &mut failures), l2.clone()),
        ("label-caption on L2", tok("--dsw-alias-label-caption", &mut failures), l2.clone()),
        ("label-dimmed on base", tok("--dsw-alias-label-dimmed", &mut failures), base.clone()),
        ("label-dimmed on L1", tok("--dsw-alias-label-dimmed", &mut failures), l1.clone()),
        ("label-dimmed on L2", tok("--dsw-alias-label-dimmed", &mut failures), l2.clone()),
        // Saturated buttons, send button, error button, inverted badges
        ("label-on-color on brand-primary", tok("--dsw-alias-label-on-color", &mut failures), tok("--dsw-alias-brand-primary", &mut failures)),
        ("label-on-color on send-hover (deepseek-500)", tok("--dsw-alias-label-on-color", &mut failures), tok("--dsw-static-deepseek-500", &mut failures)),
        ("label-on-color on error-primary", tok("--dsw-alias-label-on-color", &mut failures), tok("--dsw-alias-state-error-primary", &mut failures)),
        ("label-primary-foreground on brand-primary", tok("--dsw-alias-label-primary-foreground", &mut failures), tok("--dsw-alias-brand-primary", &mut failures)),
        ("label-primary-foreground on button-primary-hover", tok("--dsw-alias-label-primary-foreground", &mut failures), tok("--dsw-alias-button-primary-hover", &mut failures)),
        ("label-primary-inverted on contrast-fill (bluish-50)", tok("--dsw-alias-label-primary-inverted", &mut failures), tok("--dsw-static-neutral-bluish-50", &mut failures)),
        // Links, brand text, semantic states on base / L1 / L2 / badges
        ("link on base", tok("--dsw-alias-link", &mut failures), base.clone()),
        ("link on L2", tok("--dsw-alias-link", &mut failures), l2.clone()),
        ("success on L2", tok("--dsw-alias-state-success-primary", &mut failures), l2.clone()),
        ("success on success-tertiary", tok("--dsw-alias-state-success-primary", &mut failures), tok("--dsw-static-green-900", &mut failures)),
        ("warn on L2", tok("--dsw-alias-state-warn-primary", &mut failures), l2.clone()),
        ("warn-label on warn-tertiary", tok("--dsw-alias-state-warn-label", &mut failures), tok("--dsw-static-amber-900", &mut failures)),
        ("error on base", tok("--dsw-alias-state-error-primary", &mut failures), base.clone()),
        ("error on L1", tok("--dsw-alias-state-error-primary", &mut failures), l1.clone()),
        ("error on L2", tok("--dsw-alias-state-error-primary", &mut failures), l2.clone()),
        ("done on L2", tok("--dsw-alias-state-done-primary", &mut failures), l2.clone()),
        ("business on business-tertiary", tok("--dsw-alias-state-business-primary", &mut failures), tok("--dsw-static-deepseek-800", &mut failures)),
        // Toast, tooltip, sidebar, hovercard
        ("toast-label on toast-bg", tok("--dsw-static-neutral-bluish-00", &mut failures), toast.clone()),
        ("toast-action on toast-bg", tok("--dsw-static-deepseek-400", &mut failures), toast),
        ("sidebar primary ink on sidebar-fill", tok("--dsw-alias-label-primary", &mut failures), deep),
        ("sidebar active ink on active-accent", tok("--dsw-alias-label-primary", &mut failures), sel),
        ("hovercard secondary on hovercard-bg", tok("--dsw-static-neutral-bluish-300", &mut failures), l2.clone()),
        ("hovercard tertiary on hovercard-bg", tok("--dsw-static-neutral-bluish-400", &mut failures), l2.clone()),
        // Shiki syntax tokens on code block background
        ("shiki foreground", tok("--shiki-foreground", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki string", tok("--shiki-token-string", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki function", tok("--shiki-token-function", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki constant", tok("--shiki-token-constant", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki keyword", tok("--shiki-token-keyword", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki parameter", tok("--shiki-token-parameter", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki link", tok("--shiki-token-link", &mut failures), tok("--shiki-background", &mut failures)),
        ("shiki comment", tok("--shiki-token-comment", &mut failures), tok("--shiki-background", &mut failures)),
        // File diff & JSON tree
        ("diff added marker on added-bg", tok("--dsw-alias-file-diff-added-marker", &mut failures), tok("--dsw-alias-file-diff-added-bg", &mut failures)),
        ("diff deleted marker on deleted-bg", tok("--dsw-alias-file-diff-deleted-marker", &mut failures), tok("--dsw-alias-file-diff-deleted-bg", &mut failures)),
        ("json-tree keyword on L2", tok("--dsw-alias-json-tree-keyword", &mut failures), l2.clone()),
        ("json-tree property on L2", tok("--dsw-alias-json-tree-property", &mut failures), l2.clone()),
        ("json-tree string on L2", tok("--dsw-alias-json-tree-string", &mut failures), l2.clone()),
        // Selection surface
        ("selection text on composited base", "#f8f8f2".to_owned(), selection_bg),
    ];

    let ui_pairs: Vec<(&'static str, String, String)> = vec![
        ("scrollbar-bg-l1 on base", tok("--dsw-alias-scrollbar-bg-l1", &mut failures), base.clone()),
        ("scrollbar-hover-l1 on base", tok("--dsw-alias-scrollbar-hover-l1", &mut failures), base.clone()),
        ("scrollbar-bg-l2 on L2", tok("--dsw-alias-scrollbar-bg-l2", &mut failures), l2.clone()),
        ("scrollbar-hover-l2 on L2", tok("--dsw-alias-scrollbar-hover-l2", &mut failures), l2.clone()),
        ("focus-ring on base", tok("--dsw-alias-state-business-primary", &mut failures), base),
        ("focus-ring on L2", tok("--dsw-alias-state-business-primary", &mut failures), l2.clone()),
        ("state-idle on L2", tok("--dsw-alias-state-idle-primary", &mut failures), l2.clone()),
        ("border-l4 on L2", tok("--dsw-alias-border-l4", &mut failures), l2),
        ("switch-thumb on off track (border-l3 over L2)", tok("--dsw-alias-switch-thumb", &mut failures), switch_off_track),
    ];

    let mut results = Vec::with_capacity(text_pairs.len() + ui_pairs.len());
    let mut text_aa_passed = 0usize;
    let mut text_aaa_passed = 0usize;
    let mut ui_aa_passed = 0usize;

    for (label, fg, bg) in &text_pairs {
        match contrast_ratio(fg, bg) {
            Ok(ratio) => {
                let pass_aa = ratio >= WCAG_AA_TEXT;
                let pass_aaa = ratio >= WCAG_AAA_TEXT;
                if pass_aa {
                    text_aa_passed += 1;
                } else {
                    failures.push(format!(
                        "WCAG AA text contrast failed ({ratio:.2}:1 < 4.5:1) for {label} ({fg} on {bg})"
                    ));
                }
                if pass_aaa {
                    text_aaa_passed += 1;
                }
                results.push(PairResult {
                    label,
                    kind: PairKind::Text,
                    fg: fg.clone(),
                    bg: bg.clone(),
                    ratio,
                    min_ratio: WCAG_AA_TEXT,
                    pass_aa,
                    pass_aaa,
                });
            }
            Err(err) => failures.push(format!("WCAG text pair `{label}` invalid color: {err}")),
        }
    }

    for (label, fg, bg) in &ui_pairs {
        match contrast_ratio(fg, bg) {
            Ok(ratio) => {
                let pass_aa = ratio >= WCAG_AA_UI;
                if pass_aa {
                    ui_aa_passed += 1;
                } else {
                    failures.push(format!(
                        "WCAG AA UI contrast failed ({ratio:.2}:1 < 3.0:1) for {label} ({fg} on {bg})"
                    ));
                }
                results.push(PairResult {
                    label,
                    kind: PairKind::Ui,
                    fg: fg.clone(),
                    bg: bg.clone(),
                    ratio,
                    min_ratio: WCAG_AA_UI,
                    pass_aa,
                    pass_aaa: false,
                });
            }
            Err(err) => failures.push(format!("WCAG UI pair `{label}` invalid color: {err}")),
        }
    }

    if failures.is_empty() {
        Ok(WcagReport {
            results,
            text_pairs: text_pairs.len(),
            text_aa_passed,
            text_aaa_passed,
            ui_pairs: ui_pairs.len(),
            ui_aa_passed,
        })
    } else {
        Err(failures)
    }
}

fn is_valid_css_var_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("--") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn check_monotonic_tokens(kind: &str, names: &[&str], failures: &mut Vec<String>) {
    for pair in names.windows(2) {
        let prev_name = pair[0];
        let curr_name = pair[1];
        let (Some(prev_val), Some(curr_val)) = (token_value(prev_name), token_value(curr_name)) else {
            failures.push(format!("missing token in {kind}: {prev_name} / {curr_name}"));
            continue;
        };
        match (parse_color(prev_val), parse_color(curr_val)) {
            (Ok(p), Ok(c)) => {
                let lp = relative_luminance(p);
                let lc = relative_luminance(c);
                if lp.partial_cmp(&lc) != Some(std::cmp::Ordering::Less) {
                    failures.push(format!(
                        "non-monotonic {kind}: {prev_name} ({prev_val}, L={lp:.5}) >= {curr_name} ({curr_val}, L={lc:.5})"
                    ));
                }
            }
            (Err(e), _) | (_, Err(e)) => {
                failures.push(format!("unparseable color in {kind} ({prev_name}/{curr_name}): {e}"));
            }
        }
    }
}

/// Verify token syntax/uniqueness, strict luminance monotonicity on surface & static ramps,
/// card fill/hover distinctness, and dark-scoped `SURFACE_STYLE`.
pub fn verify_monotonic_ramps() -> Result<RampReport, Vec<String>> {
    let mut failures = Vec::new();
    let mut seen = HashSet::new();
    let mut token_count = 0usize;

    for entry in all_tokens() {
        token_count += 1;
        if !seen.insert(entry.name) {
            failures.push(format!("duplicate CSS custom property name: {}", entry.name));
        }
        if !is_valid_css_var_name(entry.name) {
            failures.push(format!("invalid CSS custom property name: {}", entry.name));
        }
        if entry.value.trim().is_empty() {
            failures.push(format!("empty value for {}", entry.name));
        }
    }

    if token_value("--dsw-static-neutral-bluish-750") == Some("#6272a4") {
        failures.push("750 surface must never be comment blue (#6272a4)".to_owned());
    }
    if token_value("--dsw-static-neutral-850") == token_value("--dsw-static-neutral-800") {
        failures.push("card-fill (neutral-850) must differ from card-fill-hover (neutral-800)".to_owned());
    }

    const SURFACE_LADDER: &[&str] = &[
        "--dsw-static-neutral-bluish-1000",
        "--dsw-specific-sidebar-fill",
        "--dsw-alias-bg-base",
        "--dsw-alias-bg-layer-1",
        "--dsw-alias-bg-layer-2",
        "--dsw-static-neutral-bluish-750",
        "--dsw-alias-bg-layer-3",
        "--dsw-alias-bg-multi-select",
    ];
    check_monotonic_tokens("surface elevation ladder", SURFACE_LADDER, &mut failures);

    const BLUISH_RAMP: &[&str] = &[
        "--dsw-static-neutral-bluish-1000",
        "--dsw-static-neutral-bluish-900",
        "--dsw-static-neutral-bluish-950",
        "--dsw-static-neutral-bluish-875",
        "--dsw-static-neutral-bluish-850",
        "--dsw-static-neutral-bluish-750",
        "--dsw-static-neutral-bluish-800",
        "--dsw-static-neutral-bluish-700",
        "--dsw-static-neutral-bluish-600",
        "--dsw-static-neutral-bluish-500",
        "--dsw-static-neutral-bluish-400",
        "--dsw-static-neutral-bluish-300",
        "--dsw-static-neutral-bluish-200",
        "--dsw-static-neutral-bluish-150",
        "--dsw-static-neutral-bluish-100",
        "--dsw-static-neutral-bluish-50",
    ];
    check_monotonic_tokens("neutral-bluish ramp", BLUISH_RAMP, &mut failures);

    const NEUTRAL_RAMP: &[&str] = &[
        "--dsw-static-neutral-1000",
        "--dsw-static-neutral-850",
        "--dsw-static-neutral-800",
        "--dsw-static-neutral-700",
        "--dsw-static-neutral-600",
        "--dsw-static-neutral-550",
        "--dsw-static-neutral-00",
    ];
    check_monotonic_tokens("neutral ramp", NEUTRAL_RAMP, &mut failures);

    let blocks = parse_css_blocks(SURFACE_STYLE);
    if blocks.len() < 3 {
        failures.push(format!("SURFACE_STYLE expected >= 3 rules, found {}", blocks.len()));
    }
    for block in &blocks {
        for part in block.selector.split(',').map(str::trim) {
            if !part.starts_with("body[data-ds-dark-theme]") {
                failures.push(format!("unscoped SURFACE_STYLE selector: {part}"));
            }
        }
    }
    for needle in ["::selection", "rgba(189, 147, 249, 0.34)", "caret-color: #ff79c6", "text-underline-offset: 0.18em"] {
        if !SURFACE_STYLE.contains(needle) {
            failures.push(format!("SURFACE_STYLE missing expected declaration `{needle}`"));
        }
    }

    if failures.is_empty() {
        Ok(RampReport {
            token_count,
            surface_ladder_steps: SURFACE_LADDER.len(),
            bluish_ramp_steps: BLUISH_RAMP.len(),
            neutral_ramp_steps: NEUTRAL_RAMP.len(),
            surface_style_rules: blocks.len(),
        })
    } else {
        Err(failures)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_rgb_and_rgba() {
        assert_eq!(parse_color("#282a36").unwrap(), Rgba { r: 40.0, g: 42.0, b: 54.0, a: 1.0 });
        assert_eq!(parse_color("#F8F8F2").unwrap(), Rgba { r: 248.0, g: 248.0, b: 242.0, a: 1.0 });
        assert_eq!(parse_color("rgb(40, 42, 54)").unwrap(), Rgba { r: 40.0, g: 42.0, b: 54.0, a: 1.0 });
        assert_eq!(parse_color("rgba(189, 147, 249, 0.34)").unwrap(), Rgba { r: 189.0, g: 147.0, b: 249.0, a: 0.34 });
        assert!(parse_color("#fff").is_err());
        assert!(parse_color("rgba(300, 0, 0, 1)").is_err());
        assert!(parse_color("rgba(0, 0, 0, 1.5)").is_err());
        assert!(parse_color("hsl(0, 0%, 0%)").is_err());
    }

    #[test]
    fn wcag_reference_ratios_and_alpha_compositing() {
        let bw = contrast_ratio("#ffffff", "#000000").unwrap();
        assert!((bw - 21.0).abs() < 1e-9, "black/white must be 21:1, got {bw}");
        let same = contrast_ratio("#282a36", "#282a36").unwrap();
        assert!((same - 1.0).abs() < 1e-9, "same color must be 1:1, got {same}");

        // Alpha compositing: 50% white over black == rgb(127.5, 127.5, 127.5)
        let half = composite_over(parse_color("rgba(255, 255, 255, 0.5)").unwrap(), parse_color("#000000").unwrap());
        assert!((half.r - 127.5).abs() < 1e-9);
        assert!((half.a - 1.0).abs() < 1e-9);

        // Translucent foreground composited automatically over background
        let ratio_translucent = contrast_ratio("rgba(248, 248, 242, 0.5)", "#282a36").unwrap();
        let ratio_opaque = contrast_ratio("#f8f8f2", "#282a36").unwrap();
        assert!(ratio_translucent > 1.0 && ratio_translucent < ratio_opaque);
    }

    #[test]
    fn all_dracula_wcag_and_ramp_invariants_pass() {
        let wcag = verify_wcag().expect("all 57 WCAG pairs must pass");
        assert_eq!(wcag.text_pairs, 48);
        assert_eq!(wcag.text_aa_passed, 48);
        assert_eq!(wcag.ui_pairs, 9);
        assert_eq!(wcag.ui_aa_passed, 9);
        assert!(wcag.text_aaa_passed > 20, "expected substantial AAA coverage, got {}", wcag.text_aaa_passed);

        let ramps = verify_monotonic_ramps().expect("all ramp monotonicity checks must pass");
        assert_eq!(ramps.token_count, 167);
        assert_eq!(ramps.surface_ladder_steps, 8);
        assert_eq!(ramps.bluish_ramp_steps, 16);
        assert_eq!(ramps.neutral_ramp_steps, 7);
        assert_eq!(ramps.surface_style_rules, 3);
    }
}
