//! WCAG 2.1 sRGB contrast engine and dual-theme M3 surface/ramp monotonicity checks.

use crate::coverage::parse_css_blocks;
use crate::palette::{
    DARK_SCHEME, LIGHT_SCHEME, M3Scheme, all_tokens, dark_token_value, light_token_value,
    rgba_from_hex, surface_style,
};

/// WCAG 2.1 Level AA minimum contrast ratio for normal text and disabled controls.
pub const WCAG_AA_TEXT: f64 = 4.5;
/// WCAG 2.1 Level AAA contrast ratio for normal text (tracked as advisory metric).
pub const WCAG_AAA_TEXT: f64 = 7.0;
/// WCAG 2.1 Level AA minimum contrast ratio for non-text UI components.
pub const WCAG_AA_UI: f64 = 3.0;

/// Parsed sRGB color with alpha channel in `[0.0, 1.0]`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

/// Parse `#rrggbb`, `rgb(r, g, b)`, or `rgba(r, g, b, a)`.
pub fn parse_color(input: &str) -> Result<Rgba, String> {
    let s = input.trim();
    if let Some(hex) = s.strip_prefix('#') {
        if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("unsupported hex color: {input}"));
        }
        let r = u8::from_str_radix(&hex[0..2], 16).map_err(|e| e.to_string())?;
        let g = u8::from_str_radix(&hex[2..4], 16).map_err(|e| e.to_string())?;
        let b = u8::from_str_radix(&hex[4..6], 16).map_err(|e| e.to_string())?;
        return Ok(Rgba {
            r: f64::from(r),
            g: f64::from(g),
            b: f64::from(b),
            a: 1.0,
        });
    }

    let lower = s.to_ascii_lowercase();
    let inner = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|rest| rest.strip_suffix(')'))
        .ok_or_else(|| format!("unsupported color format: {input}"))?;

    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    if parts.len() != 3 && parts.len() != 4 {
        return Err(format!("invalid rgb/rgba component count: {input}"));
    }

    let parse_chan = |part: &str| -> Result<f64, String> {
        let v: f64 = part
            .parse()
            .map_err(|_| format!("invalid channel `{part}` in {input}"))?;
        if !(0.0..=255.0).contains(&v) {
            return Err(format!("channel out of range `{part}` in {input}"));
        }
        Ok(v)
    };
    let r = parse_chan(parts[0])?;
    let g = parse_chan(parts[1])?;
    let b = parse_chan(parts[2])?;
    let a = if parts.len() == 4 {
        let v: f64 = parts[3]
            .parse()
            .map_err(|_| format!("invalid alpha `{}` in {input}", parts[3]))?;
        if !(0.0..=1.0).contains(&v) {
            return Err(format!("alpha out of range `{}` in {input}", parts[3]));
        }
        v
    } else {
        1.0
    };
    Ok(Rgba { r, g, b, a })
}

/// Porter-Duff source-over compositing onto an opaque background.
pub fn composite_over(fg: Rgba, bg: Rgba) -> Rgba {
    let a = fg.a;
    Rgba {
        r: fg.r * a + bg.r * (1.0 - a),
        g: fg.g * a + bg.g * (1.0 - a),
        b: fg.b * a + bg.b * (1.0 - a),
        a: 1.0,
    }
}

fn srgb_linear(channel_255: f64) -> f64 {
    let c = channel_255 / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// WCAG 2.1 relative luminance in `[0.0, 1.0]`.
pub fn relative_luminance(color: Rgba) -> f64 {
    0.2126 * srgb_linear(color.r) + 0.7152 * srgb_linear(color.g) + 0.0722 * srgb_linear(color.b)
}

/// WCAG 2.1 relative luminance of a CSS color string.
pub fn luminance_of(color: &str) -> Result<f64, String> {
    Ok(relative_luminance(parse_color(color)?))
}

/// WCAG 2.1 contrast ratio between foreground and background (auto-compositing alpha).
pub fn contrast_ratio(fg_str: &str, bg_str: &str) -> Result<f64, String> {
    let bg = parse_color(bg_str)?;
    let mut fg = parse_color(fg_str)?;
    if fg.a < 1.0 {
        fg = composite_over(fg, bg);
    }
    let l1 = relative_luminance(fg);
    let l2 = relative_luminance(bg);
    Ok((l1.max(l2) + 0.05) / (l1.min(l2) + 0.05))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairKind {
    Text,
    Ui,
}

#[derive(Debug, Clone)]
pub struct PairResult {
    pub label: String,
    pub kind: PairKind,
    pub fg: String,
    pub bg: String,
    pub ratio: f64,
    pub min_ratio: f64,
    pub pass_aa: bool,
    pub pass_aaa: bool,
}

#[derive(Debug, Clone)]
pub struct WcagReport {
    pub text_pairs: usize,
    pub text_aa_passed: usize,
    pub text_aaa_passed: usize,
    pub ui_pairs: usize,
    pub ui_aa_passed: usize,
    pub results: Vec<PairResult>,
}

#[derive(Debug, Clone)]
pub struct RampReport {
    pub token_count: usize,
    pub surface_ladder_steps: usize,
    pub bluish_ramp_steps: usize,
    pub neutral_ramp_steps: usize,
    pub surface_style_rules: usize,
}

fn composite_rgb_string(fg_str: &str, bg_str: &str) -> Result<String, String> {
    let c = composite_over(parse_color(fg_str)?, parse_color(bg_str)?);
    Ok(format!(
        "rgb({}, {}, {})",
        c.r.round() as u8,
        c.g.round() as u8,
        c.b.round() as u8
    ))
}

fn collect_scheme_pairs(
    mode_tag: &str,
    s: &M3Scheme,
    lookup: fn(&str) -> Option<&'static str>,
    text_pairs: &mut Vec<(String, String, String)>,
    ui_pairs: &mut Vec<(String, String, String)>,
    failures: &mut Vec<String>,
) {
    let tok = |name: &str, errs: &mut Vec<String>| -> String {
        match lookup(name) {
            Some(v) => v.to_owned(),
            None => {
                errs.push(format!("{mode_tag}: missing required token {name}"));
                String::new()
            }
        }
    };

    let mut add_text = |label: &str, fg: String, bg: String| {
        text_pairs.push((format!("{mode_tag}: {label}"), fg, bg));
    };
    let mut add_ui = |label: &str, fg: String, bg: String| {
        ui_pairs.push((format!("{mode_tag}: {label}"), fg, bg));
    };

    // 1. M3 core role contract pairs (exact parity with ps-tool theme verification).
    for (label, fg, bg) in [
        ("role on_surface / surface", s.on_surface, s.surface),
        (
            "role on_surface / container_low",
            s.on_surface,
            s.surface_container_low,
        ),
        (
            "role on_surface / container",
            s.on_surface,
            s.surface_container,
        ),
        (
            "role on_surface / container_high",
            s.on_surface,
            s.surface_container_high,
        ),
        (
            "role on_surface_variant / surface",
            s.on_surface_variant,
            s.surface,
        ),
        (
            "role on_surface_variant / container",
            s.on_surface_variant,
            s.surface_container,
        ),
        (
            "role on_surface_variant / container_high",
            s.on_surface_variant,
            s.surface_container_high,
        ),
        (
            "role on_surface_subtle / surface",
            s.on_surface_subtle,
            s.surface,
        ),
        (
            "role on_surface_subtle / container",
            s.on_surface_subtle,
            s.surface_container,
        ),
        (
            "role on_surface_subtle / container_high",
            s.on_surface_subtle,
            s.surface_container_high,
        ),
        ("role on_primary / primary", s.on_primary, s.primary),
        (
            "role on_primary_container / primary_container",
            s.on_primary_container,
            s.primary_container,
        ),
        (
            "role on_secondary_container / secondary_container",
            s.on_secondary_container,
            s.secondary_container,
        ),
        ("role on_tertiary / tertiary", s.on_tertiary, s.tertiary),
        (
            "role on_tertiary_container / tertiary_container",
            s.on_tertiary_container,
            s.tertiary_container,
        ),
        ("role on_info / info", s.on_info, s.info),
        (
            "role on_info_container / info_container",
            s.on_info_container,
            s.info_container,
        ),
        ("role on_success / success", s.on_success, s.success),
        (
            "role on_success_container / success_container",
            s.on_success_container,
            s.success_container,
        ),
        ("role on_warning / warning", s.on_warning, s.warning),
        (
            "role on_warning_container / warning_container",
            s.on_warning_container,
            s.warning_container,
        ),
        ("role on_caution / caution", s.on_caution, s.caution),
        (
            "role on_caution_container / caution_container",
            s.on_caution_container,
            s.caution_container,
        ),
        ("role on_error / error", s.on_error, s.error),
        (
            "role on_error_container / error_container",
            s.on_error_container,
            s.error_container,
        ),
        (
            "role on_disabled / disabled_container",
            s.on_disabled,
            s.disabled_container,
        ),
        ("role on_disabled / surface", s.on_disabled, s.surface),
        (
            "role inverse_on_surface / inverse_surface",
            s.inverse_on_surface,
            s.inverse_surface,
        ),
        (
            "role inverse_primary / inverse_surface",
            s.inverse_primary,
            s.inverse_surface,
        ),
    ] {
        add_text(label, fg.to_owned(), bg.to_owned());
    }

    // 2. Applied DSH token surface/foreground pairs.
    let base = tok("--dsw-alias-bg-base", failures);
    let l1 = tok("--dsw-alias-bg-layer-1", failures);
    let l2 = tok("--dsw-alias-bg-layer-2", failures);
    let l3 = tok("--dsw-alias-bg-layer-3", failures);
    let sidebar = tok("--dsw-specific-sidebar-fill", failures);
    let nav_active = tok("--dsw-specific-sidebar-nav-item-active", failures);
    let brand = tok("--dsw-alias-brand-primary", failures);
    let brand_hover = tok("--dsw-alias-button-primary-hover", failures);
    let label_primary = tok("--dsw-alias-label-primary", failures);
    let label_secondary = tok("--dsw-alias-label-secondary", failures);
    let label_tertiary = tok("--dsw-alias-label-tertiary", failures);
    let label_dimmed = tok("--dsw-alias-label-dimmed", failures);
    let on_color = tok("--dsw-alias-label-on-color", failures);
    let primary_fg = tok("--dsw-alias-label-primary-foreground", failures);
    let toast_bg = tok("--dsw-alias-toast-bg", failures);
    let tooltip_bg = tok("--dsw-alias-tooltip-bg", failures);
    let hovercard_bg = tok("--dsw-alias-hovercard-bg", failures);
    let shiki_bg = tok("--shiki-background", failures);

    let selection_overlay = rgba_from_hex(s.primary, 0.28);
    let selection_bg = composite_rgb_string(&selection_overlay, &base).unwrap_or_else(|e| {
        failures.push(format!("{mode_tag}: selection composite failed: {e}"));
        String::new()
    });
    let border_l3 = tok("--dsw-alias-border-l3", failures);
    let switch_off_track = composite_rgb_string(&border_l3, &l2).unwrap_or_else(|e| {
        failures.push(format!("{mode_tag}: switch track composite failed: {e}"));
        String::new()
    });

    add_text("label-primary on base", label_primary.clone(), base.clone());
    add_text("label-primary on L1", label_primary.clone(), l1.clone());
    add_text("label-primary on L2", label_primary.clone(), l2.clone());
    add_text("label-primary on L3", label_primary.clone(), l3.clone());
    add_text(
        "label-secondary on base",
        label_secondary.clone(),
        base.clone(),
    );
    add_text("label-secondary on L2", label_secondary.clone(), l2.clone());
    add_text(
        "label-tertiary on base",
        label_tertiary.clone(),
        base.clone(),
    );
    add_text("label-tertiary on L2", label_tertiary.clone(), l2.clone());
    add_text("label-dimmed on base", label_dimmed.clone(), base.clone());
    add_text("label-dimmed on L1", label_dimmed, l1.clone());
    add_text(
        "sidebar label-primary",
        label_primary.clone(),
        sidebar.clone(),
    );
    add_text("sidebar label-secondary", label_secondary, sidebar.clone());
    add_text("sidebar label-tertiary", label_tertiary, sidebar);
    add_text(
        "sidebar nav-active label",
        label_primary.clone(),
        nav_active,
    );
    add_text("primary button text", primary_fg, brand.clone());
    add_text("primary button hover text", on_color.clone(), brand_hover);
    add_text(
        "info/send button text",
        on_color,
        tok("--dsw-alias-button-info-fill", failures),
    );
    add_text(
        "contrast button inverted label",
        tok("--dsw-alias-label-primary-inverted", failures),
        tok("--dsw-alias-button-contrast-fill", failures),
    );
    add_text("brand link on base", brand.clone(), base.clone());
    add_text("brand link on L2", brand, l2.clone());
    add_text(
        "state-success on L2",
        tok("--dsw-alias-state-success-primary", failures),
        l2.clone(),
    );
    add_text(
        "state-warn on L2",
        tok("--dsw-alias-state-warn-primary", failures),
        l2.clone(),
    );
    add_text(
        "state-error on L2",
        tok("--dsw-alias-state-error-primary", failures),
        l2.clone(),
    );
    add_text(
        "toast label on toast-bg",
        tok("--dsw-alias-toast-label", failures),
        toast_bg.clone(),
    );
    add_text(
        "toast action on toast-bg",
        tok("--dsw-alias-toast-action", failures),
        toast_bg,
    );
    add_text(
        "tooltip label on tooltip-bg",
        tok("--dsw-alias-tooltip-label", failures),
        tooltip_bg,
    );
    add_text(
        "hovercard primary",
        tok("--dsw-alias-hovercard-label-primary", failures),
        hovercard_bg.clone(),
    );
    add_text(
        "hovercard secondary",
        tok("--dsw-alias-hovercard-label-secondary", failures),
        hovercard_bg.clone(),
    );
    add_text(
        "hovercard tertiary",
        tok("--dsw-alias-hovercard-label-tertiary", failures),
        hovercard_bg.clone(),
    );
    add_text(
        "hovercard state-done",
        tok("--dsw-alias-hovercard-state-done", failures),
        hovercard_bg.clone(),
    );
    add_text(
        "hovercard state-error",
        tok("--dsw-alias-hovercard-state-error", failures),
        hovercard_bg,
    );
    add_text(
        "shiki foreground",
        tok("--shiki-foreground", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki string",
        tok("--shiki-token-string", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki function",
        tok("--shiki-token-function", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki constant",
        tok("--shiki-token-constant", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki keyword",
        tok("--shiki-token-keyword", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki parameter",
        tok("--shiki-token-parameter", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki link",
        tok("--shiki-token-link", failures),
        shiki_bg.clone(),
    );
    add_text(
        "shiki comment",
        tok("--shiki-token-comment", failures),
        shiki_bg,
    );
    add_text(
        "diff added marker on added-bg",
        tok("--dsw-alias-file-diff-added-marker", failures),
        tok("--dsw-alias-file-diff-added-bg", failures),
    );
    add_text(
        "diff added code text on added-bg",
        label_primary.clone(),
        tok("--dsw-alias-file-diff-added-bg", failures),
    );
    add_text(
        "diff deleted marker on deleted-bg",
        tok("--dsw-alias-file-diff-deleted-marker", failures),
        tok("--dsw-alias-file-diff-deleted-bg", failures),
    );
    add_text(
        "diff deleted code text on deleted-bg",
        label_primary.clone(),
        tok("--dsw-alias-file-diff-deleted-bg", failures),
    );
    add_text(
        "json-tree keyword on L2",
        tok("--dsw-alias-json-tree-keyword", failures),
        l2.clone(),
    );
    add_text(
        "json-tree property on L2",
        tok("--dsw-alias-json-tree-property", failures),
        l2.clone(),
    );
    add_text(
        "json-tree string on L2",
        tok("--dsw-alias-json-tree-string", failures),
        l2.clone(),
    );
    add_text(
        "selection text on composited base",
        label_primary,
        selection_bg,
    );

    // 3. UI component contrast pairs (>= 3.0:1).
    add_ui(
        "scrollbar-bg-l1 on base",
        tok("--dsw-alias-scrollbar-bg-l1", failures),
        base.clone(),
    );
    add_ui(
        "scrollbar-hover-l1 on base",
        tok("--dsw-alias-scrollbar-hover-l1", failures),
        base.clone(),
    );
    add_ui(
        "scrollbar-bg-l2 on L2",
        tok("--dsw-alias-scrollbar-bg-l2", failures),
        l2.clone(),
    );
    add_ui(
        "scrollbar-hover-l2 on L2",
        tok("--dsw-alias-scrollbar-hover-l2", failures),
        l2.clone(),
    );
    add_ui(
        "focus-ring on base",
        tok("--dsw-alias-state-business-primary", failures),
        base,
    );
    add_ui(
        "focus-ring on L2",
        tok("--dsw-alias-state-business-primary", failures),
        l2.clone(),
    );
    add_ui(
        "state-idle on L2",
        tok("--dsw-alias-state-idle-primary", failures),
        l2.clone(),
    );
    add_ui(
        "border-l4 on L2",
        tok("--dsw-alias-border-l4", failures),
        l2,
    );
    add_ui(
        "switch-thumb on off track",
        tok("--dsw-alias-switch-thumb", failures),
        switch_off_track,
    );
}

/// Verify all WCAG 2.1 text (>= 4.5:1) and UI (>= 3.0:1) pairs for BOTH Dark and Light.
pub fn verify_wcag() -> Result<WcagReport, Vec<String>> {
    let mut failures = Vec::new();
    let mut text_pairs = Vec::new();
    let mut ui_pairs = Vec::new();

    collect_scheme_pairs(
        "dark",
        &DARK_SCHEME,
        dark_token_value,
        &mut text_pairs,
        &mut ui_pairs,
        &mut failures,
    );
    collect_scheme_pairs(
        "light",
        &LIGHT_SCHEME,
        light_token_value,
        &mut text_pairs,
        &mut ui_pairs,
        &mut failures,
    );

    let mut results = Vec::with_capacity(text_pairs.len() + ui_pairs.len());
    let mut text_aa_passed = 0usize;
    let mut text_aaa_passed = 0usize;
    let mut ui_aa_passed = 0usize;

    for (label, fg, bg) in text_pairs {
        match contrast_ratio(&fg, &bg) {
            Ok(ratio) => {
                let pass_aa = ratio >= WCAG_AA_TEXT;
                let pass_aaa = ratio >= WCAG_AAA_TEXT;
                if pass_aa {
                    text_aa_passed += 1;
                } else {
                    failures.push(format!("WCAG AA text contrast failed ({ratio:.2}:1 < 4.5:1) for {label} ({fg} on {bg})"));
                }
                if pass_aaa {
                    text_aaa_passed += 1;
                }
                results.push(PairResult {
                    label,
                    kind: PairKind::Text,
                    fg,
                    bg,
                    ratio,
                    min_ratio: WCAG_AA_TEXT,
                    pass_aa,
                    pass_aaa,
                });
            }
            Err(err) => failures.push(format!("WCAG text pair `{label}` invalid color: {err}")),
        }
    }

    for (label, fg, bg) in ui_pairs {
        match contrast_ratio(&fg, &bg) {
            Ok(ratio) => {
                let pass_aa = ratio >= WCAG_AA_UI;
                if pass_aa {
                    ui_aa_passed += 1;
                } else {
                    failures.push(format!("WCAG AA UI contrast failed ({ratio:.2}:1 < 3.0:1) for {label} ({fg} on {bg})"));
                }
                results.push(PairResult {
                    label,
                    kind: PairKind::Ui,
                    fg,
                    bg,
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
            text_pairs: results.iter().filter(|r| r.kind == PairKind::Text).count(),
            text_aa_passed,
            text_aaa_passed,
            ui_pairs: results.iter().filter(|r| r.kind == PairKind::Ui).count(),
            ui_aa_passed,
            results,
        })
    } else {
        Err(failures)
    }
}

fn check_monotonic_values(
    label: &str,
    items: &[(&str, &str)],
    ascending: bool,
    strict: bool,
    failures: &mut Vec<String>,
) {
    let mut prev: Option<(&str, f64)> = None;
    for &(name, val) in items {
        let Ok(lum) = luminance_of(val) else {
            failures.push(format!("{label}: invalid color for {name} ({val})"));
            continue;
        };
        if let Some((prev_name, prev_lum)) = prev {
            let ok = match (ascending, strict) {
                (true, true) => lum > prev_lum,
                (true, false) => lum >= prev_lum,
                (false, true) => lum < prev_lum,
                (false, false) => lum <= prev_lum,
            };
            if !ok {
                let dir = if ascending { "ascending" } else { "descending" };
                failures.push(format!(
                    "{label} must be {dir}: {prev_name} ({prev_lum:.5}) vs {name} ({lum:.5})"
                ));
            }
        }
        prev = Some((name, lum));
    }
}

fn check_monotonic_tokens(
    label: &str,
    names: &[&str],
    lookup: fn(&str) -> Option<&'static str>,
    ascending: bool,
    strict: bool,
    failures: &mut Vec<String>,
) {
    let mut items = Vec::with_capacity(names.len());
    for &name in names {
        match lookup(name) {
            Some(val) => items.push((name, val)),
            None => failures.push(format!("{label}: missing token {name}")),
        }
    }
    check_monotonic_values(label, &items, ascending, strict, failures);
}

/// Verify dual-theme M3 surface ladders, DSH static ramps, and `surface_style()` hygiene.
pub fn verify_monotonic_ramps() -> Result<RampReport, Vec<String>> {
    let mut failures = Vec::new();
    let token_count = all_tokens().len();

    // 1. M3 role surface ladders (dark strictly ascending, light strictly descending).
    let dark_roles = [
        (
            "surface_container_lowest",
            DARK_SCHEME.surface_container_lowest,
        ),
        ("surface", DARK_SCHEME.surface),
        ("surface_container_low", DARK_SCHEME.surface_container_low),
        ("surface_container", DARK_SCHEME.surface_container),
        ("surface_container_high", DARK_SCHEME.surface_container_high),
        (
            "surface_container_highest",
            DARK_SCHEME.surface_container_highest,
        ),
        ("surface_bright", DARK_SCHEME.surface_bright),
    ];
    check_monotonic_values(
        "dark M3 surface ladder",
        &dark_roles,
        true,
        true,
        &mut failures,
    );

    let light_roles = [
        (
            "surface_container_lowest",
            LIGHT_SCHEME.surface_container_lowest,
        ),
        ("surface", LIGHT_SCHEME.surface),
        ("surface_container_low", LIGHT_SCHEME.surface_container_low),
        ("surface_container", LIGHT_SCHEME.surface_container),
        (
            "surface_container_high",
            LIGHT_SCHEME.surface_container_high,
        ),
        (
            "surface_container_highest",
            LIGHT_SCHEME.surface_container_highest,
        ),
    ];
    check_monotonic_values(
        "light M3 surface ladder",
        &light_roles,
        false,
        true,
        &mut failures,
    );

    // 2. DSH applied surface ladders.
    const DSH_SURFACE_LADDER: &[&str] = &[
        "--dsw-alias-bg-base",
        "--dsw-alias-bg-layer-1",
        "--dsw-alias-bg-layer-2",
        "--dsw-alias-bg-layer-3",
        "--dsw-alias-bg-overlay",
    ];
    check_monotonic_tokens(
        "dark DSH surface ladder",
        DSH_SURFACE_LADDER,
        dark_token_value,
        true,
        true,
        &mut failures,
    );
    check_monotonic_tokens(
        "light DSH surface ladder",
        DSH_SURFACE_LADDER,
        light_token_value,
        false,
        true,
        &mut failures,
    );

    // 3. Static neutral-bluish ramp (1000 darkest -> 00 lightest in both themes).
    const BLUISH_RAMP: &[&str] = &[
        "--dsw-static-neutral-bluish-1000",
        "--dsw-static-neutral-bluish-950",
        "--dsw-static-neutral-bluish-900",
        "--dsw-static-neutral-bluish-875",
        "--dsw-static-neutral-bluish-850",
        "--dsw-static-neutral-bluish-800",
        "--dsw-static-neutral-bluish-750",
        "--dsw-static-neutral-bluish-700",
        "--dsw-static-neutral-bluish-600",
        "--dsw-static-neutral-bluish-500",
        "--dsw-static-neutral-bluish-400",
        "--dsw-static-neutral-bluish-310",
        "--dsw-static-neutral-bluish-300",
        "--dsw-static-neutral-bluish-200",
        "--dsw-static-neutral-bluish-150",
        "--dsw-static-neutral-bluish-100",
        "--dsw-static-neutral-bluish-90",
        "--dsw-static-neutral-bluish-75",
        "--dsw-static-neutral-bluish-60",
        "--dsw-static-neutral-bluish-55",
        "--dsw-static-neutral-bluish-50",
        "--dsw-static-neutral-bluish-00",
    ];
    check_monotonic_tokens(
        "dark neutral-bluish ramp",
        BLUISH_RAMP,
        dark_token_value,
        true,
        true,
        &mut failures,
    );
    check_monotonic_tokens(
        "light neutral-bluish ramp",
        BLUISH_RAMP,
        light_token_value,
        true,
        true,
        &mut failures,
    );

    const NEUTRAL_RAMP: &[&str] = &[
        "--dsw-static-neutral-1000",
        "--dsw-static-neutral-850",
        "--dsw-static-neutral-800",
        "--dsw-static-neutral-700",
        "--dsw-static-neutral-600",
        "--dsw-static-neutral-550",
        "--dsw-static-neutral-200",
        "--dsw-static-neutral-100",
        "--dsw-static-neutral-50",
        "--dsw-static-neutral-00",
    ];
    check_monotonic_tokens(
        "dark neutral ramp",
        NEUTRAL_RAMP,
        dark_token_value,
        true,
        true,
        &mut failures,
    );
    check_monotonic_tokens(
        "light neutral ramp",
        NEUTRAL_RAMP,
        light_token_value,
        true,
        true,
        &mut failures,
    );

    // 4. Verify surface_style() defines both Light and Dark --md-sys-color-* blocks and uses tokens in rules.
    let css = surface_style();
    let blocks = parse_css_blocks(css);
    let has_light_roles = blocks
        .iter()
        .any(|b| b.selector == "body" && b.props.len() >= 50);
    let has_dark_roles = blocks
        .iter()
        .any(|b| b.selector == "body[data-ds-dark-theme]" && b.props.len() >= 50);
    if !has_light_roles {
        failures.push("surface_style missing light `body` --md-sys-color-* role block".to_owned());
    }
    if !has_dark_roles {
        failures.push(
            "surface_style missing dark `body[data-ds-dark-theme]` --md-sys-color-* role block"
                .to_owned(),
        );
    }
    for needle in [
        "--md-sys-color-surface:",
        "--md-sys-color-on-disabled:",
        "--md-sys-control-height: 40px",
        "--md-sys-control-height-compact: 32px",
        "--md-sys-shape-corner-small: 8px",
        "body button:disabled",
        "transition-duration: 0ms",
        "body nav div:has(> button[aria-current=\"page\"])",
        "[data-menu-material]",
        "::selection",
        "caret-color: var(--md-sys-color-primary)",
        "text-underline-offset: 0.18em",
    ] {
        if !css.contains(needle) {
            failures.push(format!(
                "surface_style missing expected declaration `{needle}`"
            ));
        }
    }

    if failures.is_empty() {
        Ok(RampReport {
            token_count,
            surface_ladder_steps: dark_roles.len(),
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
        assert_eq!(
            parse_color(DARK_SCHEME.surface).unwrap(),
            Rgba {
                r: 21.0,
                g: 18.0,
                b: 24.0,
                a: 1.0
            }
        );
        assert_eq!(
            parse_color(LIGHT_SCHEME.surface).unwrap(),
            Rgba {
                r: 254.0,
                g: 247.0,
                b: 255.0,
                a: 1.0
            }
        );
        assert_eq!(
            parse_color("rgb(21, 18, 24)").unwrap(),
            Rgba {
                r: 21.0,
                g: 18.0,
                b: 24.0,
                a: 1.0
            }
        );
        assert_eq!(
            parse_color("rgba(215, 186, 255, 0.28)").unwrap(),
            Rgba {
                r: 215.0,
                g: 186.0,
                b: 255.0,
                a: 0.28
            }
        );
        assert!(parse_color("#fff").is_err());
        assert!(parse_color("rgba(300, 0, 0, 1)").is_err());
        assert!(parse_color("rgba(0, 0, 0, 1.5)").is_err());
        assert!(parse_color("hsl(0, 0%, 0%)").is_err());
    }

    #[test]
    fn wcag_reference_ratios_and_alpha_compositing() {
        let bw = contrast_ratio(LIGHT_SCHEME.surface_container_lowest, "rgb(0, 0, 0)").unwrap();
        assert!(
            (bw - 21.0).abs() < 1e-9,
            "white/black must be 21:1, got {bw}"
        );
        let same = contrast_ratio(DARK_SCHEME.surface, DARK_SCHEME.surface).unwrap();
        assert!(
            (same - 1.0).abs() < 1e-9,
            "same color must be 1:1, got {same}"
        );

        let half = composite_over(
            parse_color("rgba(255, 255, 255, 0.5)").unwrap(),
            parse_color("rgb(0, 0, 0)").unwrap(),
        );
        assert!((half.r - 127.5).abs() < 1e-9);
        assert!((half.a - 1.0).abs() < 1e-9);

        let translucent = contrast_ratio(
            &rgba_from_hex(DARK_SCHEME.on_surface, 0.5),
            DARK_SCHEME.surface,
        )
        .unwrap();
        let opaque = contrast_ratio(DARK_SCHEME.on_surface, DARK_SCHEME.surface).unwrap();
        assert!(translucent > 1.0 && translucent < opaque);
    }

    #[test]
    fn all_dual_theme_wcag_and_ramp_invariants_pass() {
        let wcag = verify_wcag().expect("all dark and light WCAG pairs must pass");
        assert_eq!(wcag.text_pairs, wcag.text_aa_passed);
        assert_eq!(wcag.ui_pairs, wcag.ui_aa_passed);
        assert!(
            wcag.text_pairs >= 150,
            "expected dual-theme coverage (>=150 text pairs), got {}",
            wcag.text_pairs
        );
        assert_eq!(wcag.ui_pairs, 18);

        let ramps = verify_monotonic_ramps().expect("all dual-theme ramp checks must pass");
        assert!(ramps.token_count >= 180);
        assert_eq!(ramps.surface_ladder_steps, 7);
        assert_eq!(ramps.bluish_ramp_steps, 22);
        assert_eq!(ramps.neutral_ramp_steps, 10);
    }
}
