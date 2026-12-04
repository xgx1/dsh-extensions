//! Single source of truth for the Official Dracula palette, all 167 verified
//! DSH/Shiki dark-mode tokens, and dark-scoped browser surface CSS.

use serde::Serialize;

/// One named entry in the Dracula palette.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PaletteEntry {
    pub name: &'static str,
    pub value: &'static str,
}

/// One CSS custom property (`--*`) and its verified dark-mode value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct TokenEntry {
    pub name: &'static str,
    pub value: &'static str,
}

// Official Dracula color constants (WCAG 2.1 AA verified).
pub const INK: &str = "#191a21";
pub const BG_DEEP: &str = "#21222c";
pub const BG: &str = "#282a36";
pub const BG_L1: &str = "#2d303e";
pub const BG_L2: &str = "#343746";
pub const BG_ELEVATED: &str = "#383b4d";
pub const BG_L3: &str = "#3d4052";
pub const SELECTION: &str = "#44475a";
pub const COMMENT: &str = "#6272a4";
pub const COMMENT_BRIGHT: &str = "#7c8cc0";
pub const SCROLL_L2: &str = "#7382b8";
pub const LABEL_DIMMED: &str = "#92a0cf";
pub const LABEL_TERTIARY: &str = "#9eaad4";
pub const LABEL_SECONDARY: &str = "#c5cde8";
pub const LABEL_SUBTLE: &str = "#d8dff2";
pub const LABEL_PRIMARY_DIMMED: &str = "#e2e6f3";
pub const LABEL_NEAR_WHITE: &str = "#f0f2fa";
pub const FG: &str = "#f8f8f2";
pub const PURPLE: &str = "#bd93f9";
pub const PURPLE_HOVER: &str = "#caa6ff";
pub const PINK: &str = "#ff79c6";
pub const CYAN: &str = "#8be9fd";
pub const GREEN: &str = "#50fa7b";
pub const YELLOW: &str = "#f1fa8c";
pub const ORANGE: &str = "#ffb86c";
pub const RED: &str = "#ff7777";
pub const DIFF_ADDED_BG: &str = "#22362c";
pub const DIFF_ADDED_GUTTER: &str = "#1c2d25";
pub const DIFF_DELETED_BG: &str = "#3d2530";
pub const DIFF_DELETED_GUTTER: &str = "#311e27";
pub const WARN_BG: &str = "#3b3328";
pub const BUSINESS_BG: &str = "#33304a";

/// Single Dracula color source (32 entries, canonical order).
pub const PALETTE: &[PaletteEntry] = &[
    PaletteEntry { name: "ink", value: INK },
    PaletteEntry { name: "bgDeep", value: BG_DEEP },
    PaletteEntry { name: "bg", value: BG },
    PaletteEntry { name: "bgL1", value: BG_L1 },
    PaletteEntry { name: "bgL2", value: BG_L2 },
    PaletteEntry { name: "bgElevated", value: BG_ELEVATED },
    PaletteEntry { name: "bgL3", value: BG_L3 },
    PaletteEntry { name: "selection", value: SELECTION },
    PaletteEntry { name: "comment", value: COMMENT },
    PaletteEntry { name: "commentBright", value: COMMENT_BRIGHT },
    PaletteEntry { name: "scrollL2", value: SCROLL_L2 },
    PaletteEntry { name: "labelDimmed", value: LABEL_DIMMED },
    PaletteEntry { name: "labelTertiary", value: LABEL_TERTIARY },
    PaletteEntry { name: "labelSecondary", value: LABEL_SECONDARY },
    PaletteEntry { name: "labelSubtle", value: LABEL_SUBTLE },
    PaletteEntry { name: "labelPrimaryDimmed", value: LABEL_PRIMARY_DIMMED },
    PaletteEntry { name: "labelNearWhite", value: LABEL_NEAR_WHITE },
    PaletteEntry { name: "fg", value: FG },
    PaletteEntry { name: "purple", value: PURPLE },
    PaletteEntry { name: "purpleHover", value: PURPLE_HOVER },
    PaletteEntry { name: "pink", value: PINK },
    PaletteEntry { name: "cyan", value: CYAN },
    PaletteEntry { name: "green", value: GREEN },
    PaletteEntry { name: "yellow", value: YELLOW },
    PaletteEntry { name: "orange", value: ORANGE },
    PaletteEntry { name: "red", value: RED },
    PaletteEntry { name: "diffAddedBg", value: DIFF_ADDED_BG },
    PaletteEntry { name: "diffAddedGutter", value: DIFF_ADDED_GUTTER },
    PaletteEntry { name: "diffDeletedBg", value: DIFF_DELETED_BG },
    PaletteEntry { name: "diffDeletedGutter", value: DIFF_DELETED_GUTTER },
    PaletteEntry { name: "warnBg", value: WARN_BG },
    PaletteEntry { name: "businessBg", value: BUSINESS_BG },
];

/// Semantic dark tokens: monotonic surfaces, borders, ink, status, menus, diffs, onboarding.
pub const ALIAS_TOKENS: &[TokenEntry] = &[
    // Surfaces: deep < base < L1 < L2 < elevated < L3 < selection
    TokenEntry { name: "--dsw-alias-bg-base", value: BG },
    TokenEntry { name: "--dsw-alias-bg-layer-1", value: BG_L1 },
    TokenEntry { name: "--dsw-alias-bg-layer-2", value: BG_L2 },
    TokenEntry { name: "--dsw-alias-bg-layer-3", value: BG_L3 },
    TokenEntry { name: "--dsw-alias-bg-overlay", value: BG_L3 },
    TokenEntry { name: "--dsw-alias-bg-module-platform", value: BG_L2 },
    TokenEntry { name: "--dsw-alias-bg-multi-select", value: SELECTION },
    TokenEntry { name: "--dsw-specific-sidebar-fill", value: BG_DEEP },
    TokenEntry { name: "--dsw-specific-login-input", value: BG_DEEP },
    TokenEntry { name: "--dsw-specific-selector", value: BG_L2 },
    TokenEntry { name: "--dsw-specific-tip", value: BG_L2 },
    TokenEntry { name: "--dsw-specific-sidebar-nav-item-active-accent", value: SELECTION },
    // Menus, toolbars, masks & skeleton (menu opacity stays crisp even with blur off)
    TokenEntry { name: "--dsw-menu-surface-fill", value: "rgba(40, 42, 54, 0.95)" },
    TokenEntry { name: "--dsw-specific-menu", value: "rgba(40, 42, 54, 0.95)" },
    TokenEntry { name: "--dsw-alias-menu-group-header-fill", value: BG_L1 },
    TokenEntry { name: "--dsw-alias-button-tool-bar-fill", value: "rgba(68, 71, 90, 0.72)" },
    TokenEntry { name: "--dsw-alias-button-tool-bar-fill-invisible", value: "rgba(33, 34, 44, 0.52)" },
    TokenEntry { name: "--dsw-alias-button-tool-bar-hover", value: "rgba(98, 114, 164, 0.62)" },
    TokenEntry { name: "--dsw-alias-bg-mask-1", value: "rgba(25, 26, 33, 0.56)" },
    TokenEntry { name: "--dsw-alias-bg-mask-2", value: "rgba(25, 26, 33, 0.24)" },
    TokenEntry { name: "--dsw-alias-bg-mask-3", value: "rgba(25, 26, 33, 0.52)" },
    TokenEntry { name: "--dsw-alias-bg-mask-photo", value: "rgba(25, 26, 33, 0.90)" },
    TokenEntry { name: "--dsw-alias-bg-mask-drop", value: "rgba(40, 42, 54, 0.78)" },
    TokenEntry { name: "--dsw-alias-bg-skeleton", value: "rgba(98, 114, 164, 0.22)" },
    TokenEntry { name: "--dsw-specific-file-upload-track", value: "rgba(98, 114, 164, 0.24)" },
    // Progressive borders (l1 < l2-thin < l2 < l3 < l4); inverted is dark-only frame hairline
    TokenEntry { name: "--dsw-alias-border-l1", value: "rgba(98, 114, 164, 0.24)" },
    TokenEntry { name: "--dsw-alias-border-l2-darkmode-thin", value: "rgba(98, 114, 164, 0.28)" },
    TokenEntry { name: "--dsw-alias-border-l2", value: "rgba(98, 114, 164, 0.42)" },
    TokenEntry { name: "--dsw-alias-border-l3", value: "rgba(139, 154, 204, 0.48)" },
    TokenEntry { name: "--dsw-alias-border-l4", value: COMMENT_BRIGHT },
    TokenEntry { name: "--dsw-alias-settings-card-stroke", value: "rgba(98, 114, 164, 0.30)" },
    TokenEntry { name: "--dsw-alias-border-inverted", value: "rgba(98, 114, 164, 0.24)" },
    TokenEntry { name: "--dsw-alias-border-inverted2", value: "rgba(98, 114, 164, 0.32)" },
    // Elevation stroke & Dracula ink shadows
    TokenEntry { name: "--dsw-elevation-stroke-color", value: "rgba(139, 154, 204, 0.48)" },
    TokenEntry { name: "--dsw-shadow-lv1", value: "0 2px 4px 0 rgba(25, 26, 33, 0.28)" },
    TokenEntry { name: "--dsw-shadow-lv1-blur", value: "0 4px 12px 0 rgba(25, 26, 33, 0.22)" },
    TokenEntry { name: "--dsw-shadow-lv2", value: "0 4px 12px 0 rgba(25, 26, 33, 0.28), 0 2px 8px 0 rgba(25, 26, 33, 0.34)" },
    TokenEntry { name: "--dsw-shadow-lv3", value: "0 0 1px 0 rgba(25, 26, 33, 0.50), 0 0 4px 0 rgba(25, 26, 33, 0.24), 0 12px 32px 0 rgba(25, 26, 33, 0.48)" },
    // Scrollbars (>= 3:1 UI visibility on base and elevated surfaces)
    TokenEntry { name: "--dsw-alias-scrollbar-bg-l1", value: COMMENT },
    TokenEntry { name: "--dsw-alias-scrollbar-hover-l1", value: COMMENT_BRIGHT },
    TokenEntry { name: "--dsw-alias-scrollbar-bg-l2", value: SCROLL_L2 },
    TokenEntry { name: "--dsw-alias-scrollbar-hover-l2", value: LABEL_TERTIARY },
    // Text hierarchy (all >= 4.5:1 on base, L1, and L2)
    TokenEntry { name: "--dsw-alias-label-primary", value: FG },
    TokenEntry { name: "--dsw-alias-label-primary-dimmed", value: LABEL_PRIMARY_DIMMED },
    TokenEntry { name: "--dsw-alias-label-primary-bluish", value: FG },
    TokenEntry { name: "--dsw-alias-label-secondary", value: LABEL_SECONDARY },
    TokenEntry { name: "--dsw-alias-label-tertiary", value: LABEL_TERTIARY },
    TokenEntry { name: "--dsw-alias-label-caption", value: LABEL_TERTIARY },
    TokenEntry { name: "--dsw-alias-label-dimmed", value: LABEL_DIMMED },
    TokenEntry { name: "--dsw-alias-label-on-color", value: BG_DEEP },
    TokenEntry { name: "--dsw-alias-label-primary-foreground", value: BG_DEEP },
    TokenEntry { name: "--dsw-alias-label-primary-inverted", value: BG },
    // Brand, links, focus ring, interactive fills & semantic states
    TokenEntry { name: "--dsw-alias-brand-primary", value: PURPLE },
    TokenEntry { name: "--dsw-alias-brand-primary-invert", value: BG_DEEP },
    TokenEntry { name: "--dsw-alias-brand-primary-new-colorprimary-new-color", value: PURPLE },
    TokenEntry { name: "--dsw-alias-brand-text", value: PURPLE },
    TokenEntry { name: "--dsw-alias-link", value: PURPLE },
    TokenEntry { name: "--dsw-alias-button-primary-hover", value: PURPLE_HOVER },
    TokenEntry { name: "--dsw-alias-button-floating-hover", value: BG_L2 },
    TokenEntry { name: "--dsw-alias-interactive-bg-hover", value: "rgba(189, 147, 249, 0.10)" },
    TokenEntry { name: "--dsw-alias-interactive-bg-active", value: "rgba(189, 147, 249, 0.18)" },
    TokenEntry { name: "--dsw-alias-interactive-bg-hover-accent", value: "rgba(189, 147, 249, 0.26)" },
    TokenEntry { name: "--dsw-alias-interactive-bg-hover-danger", value: "rgba(255, 119, 119, 0.18)" },
    TokenEntry { name: "--dsw-alias-interactive-bg-hover-solid", value: BG_L2 },
    TokenEntry { name: "--dsw-alias-turn-trigger-bg", value: "rgba(189, 147, 249, 0.10)" },
    TokenEntry { name: "--dsw-alias-turn-trigger-bg-hover", value: "rgba(189, 147, 249, 0.18)" },
    TokenEntry { name: "--dsw-alias-state-success-primary", value: GREEN },
    TokenEntry { name: "--dsw-alias-state-warn-primary", value: ORANGE },
    TokenEntry { name: "--dsw-alias-state-warn-label", value: ORANGE },
    TokenEntry { name: "--dsw-alias-state-error-primary", value: RED },
    TokenEntry { name: "--dsw-alias-state-done-primary", value: PURPLE },
    TokenEntry { name: "--dsw-alias-hovercard-state-done", value: PURPLE },
    TokenEntry { name: "--dsw-alias-chart-tools", value: PURPLE },
    TokenEntry { name: "--dsw-alias-state-business-primary", value: PURPLE },
    TokenEntry { name: "--dsw-alias-state-idle-primary", value: COMMENT_BRIGHT },
    TokenEntry { name: "--dsw-alias-switch-thumb", value: FG },
    // Markdown, diffs & JSON tree
    TokenEntry { name: "--dsw-alias-markdown-code-block", value: BG_DEEP },
    TokenEntry { name: "--dsw-alias-markdown-code-block-banner", value: BG_L2 },
    TokenEntry { name: "--dsw-alias-markdown-code-segment-unselected", value: BG_DEEP },
    TokenEntry { name: "--dsw-alias-markdown-code-segment-selected", value: SELECTION },
    TokenEntry { name: "--dsw-alias-markdown-citation", value: SELECTION },
    TokenEntry { name: "--dsw-alias-code-diff-added", value: "rgba(80, 250, 123, 0.14)" },
    TokenEntry { name: "--dsw-alias-code-diff-deleted", value: "rgba(255, 119, 119, 0.16)" },
    TokenEntry { name: "--dsw-alias-file-diff-added-bg", value: DIFF_ADDED_BG },
    TokenEntry { name: "--dsw-alias-file-diff-added-gutter", value: DIFF_ADDED_GUTTER },
    TokenEntry { name: "--dsw-alias-file-diff-added-marker", value: GREEN },
    TokenEntry { name: "--dsw-alias-file-diff-deleted-bg", value: DIFF_DELETED_BG },
    TokenEntry { name: "--dsw-alias-file-diff-deleted-gutter", value: DIFF_DELETED_GUTTER },
    TokenEntry { name: "--dsw-alias-file-diff-deleted-marker", value: RED },
    TokenEntry { name: "--dsw-alias-json-tree-hover", value: "rgba(189, 147, 249, 0.10)" },
    TokenEntry { name: "--dsw-alias-json-tree-icon", value: LABEL_TERTIARY },
    TokenEntry { name: "--dsw-alias-json-tree-keyword", value: PINK },
    TokenEntry { name: "--dsw-alias-json-tree-number", value: PURPLE },
    TokenEntry { name: "--dsw-alias-json-tree-property", value: CYAN },
    TokenEntry { name: "--dsw-alias-json-tree-punctuation", value: FG },
    TokenEntry { name: "--dsw-alias-json-tree-string", value: YELLOW },
    // Think fade gradients & onboarding
    TokenEntry { name: "--dsw-linear-gradient-think", value: "linear-gradient(180deg, #282a36 20.19%, rgba(40, 42, 54, 0) 100%)" },
    TokenEntry { name: "--dsw-linear-think-select", value: "linear-gradient(180deg, #343746 20.19%, rgba(52, 55, 70, 0) 100%)" },
    TokenEntry { name: "--dsw-alias-onboarding-accent", value: PURPLE },
    TokenEntry { name: "--dsw-alias-onboarding-card-fill", value: "rgba(52, 55, 70, 0.86)" },
    TokenEntry { name: "--dsw-alias-onboarding-secondary-fill", value: BG_L3 },
    TokenEntry { name: "--dsw-alias-onboarding-checkbox-border", value: "rgba(98, 114, 164, 0.42)" },
    TokenEntry { name: "--dsw-gradient-onboarding-violet-stops", value: "#6272a4 33.102%, #bd93f9 50.954%, #ff79c6 85.326%, #6272a4" },
    TokenEntry { name: "--dsw-gradient-onboarding-blue-stops", value: "#6272a4 18.75%, #bd93f9 51.78%, #8be9fd 86.252%, #6272a4" },
    TokenEntry { name: "--dsw-gradient-onboarding-cyan-stops", value: "#6272a4 21.154%, #8be9fd 50.954%, #50fa7b 85.326%, #6272a4" },
    // macOS vibrancy sidebar surfaces
    TokenEntry { name: "--dsw-specific-sidebar-glass-fill", value: "rgba(68, 71, 90, 0.42)" },
    TokenEntry { name: "--dsw-specific-sidebar-glass-hover", value: "rgba(98, 114, 164, 0.45)" },
    TokenEntry { name: "--dsw-specific-sidebar-glass-collapsed-fill", value: "rgba(68, 71, 90, 0.42)" },
    TokenEntry { name: "--dsw-specific-sidebar-glass-collapsed-hover", value: "rgba(98, 114, 164, 0.45)" },
    TokenEntry { name: "--dsw-specific-sidebar-tint", value: "rgba(33, 34, 44, 0.56)" },
    TokenEntry { name: "--dsw-specific-sidebar-wash-top", value: "rgba(189, 147, 249, 0.09)" },
    TokenEntry { name: "--dsw-specific-sidebar-wash-bottom", value: "rgba(139, 233, 253, 0.07)" },
];

/// Monotonic static ramps feeding indirect alias consumers (toast, tooltip, cards, badges).
pub const RAMP_TOKENS: &[TokenEntry] = &[
    TokenEntry { name: "--dsw-static-neutral-bluish-1000", value: INK },
    TokenEntry { name: "--dsw-static-neutral-bluish-950", value: BG },
    TokenEntry { name: "--dsw-static-neutral-bluish-900", value: BG_DEEP },
    TokenEntry { name: "--dsw-static-neutral-bluish-875", value: BG_L1 },
    TokenEntry { name: "--dsw-static-neutral-bluish-850", value: BG_L2 },
    TokenEntry { name: "--dsw-static-neutral-bluish-800", value: BG_L3 },
    TokenEntry { name: "--dsw-static-neutral-bluish-750", value: BG_ELEVATED },
    TokenEntry { name: "--dsw-static-neutral-bluish-700", value: SELECTION },
    TokenEntry { name: "--dsw-static-neutral-bluish-600", value: COMMENT },
    TokenEntry { name: "--dsw-static-neutral-bluish-500", value: COMMENT_BRIGHT },
    TokenEntry { name: "--dsw-static-neutral-bluish-400", value: LABEL_TERTIARY },
    TokenEntry { name: "--dsw-static-neutral-bluish-300", value: LABEL_SECONDARY },
    TokenEntry { name: "--dsw-static-neutral-bluish-200", value: LABEL_SUBTLE },
    TokenEntry { name: "--dsw-static-neutral-bluish-150", value: LABEL_PRIMARY_DIMMED },
    TokenEntry { name: "--dsw-static-neutral-bluish-100", value: LABEL_NEAR_WHITE },
    TokenEntry { name: "--dsw-static-neutral-bluish-50", value: FG },
    TokenEntry { name: "--dsw-static-neutral-bluish-00", value: FG },
    TokenEntry { name: "--dsw-static-neutral-1000", value: INK },
    TokenEntry { name: "--dsw-static-neutral-850", value: BG_L1 },
    TokenEntry { name: "--dsw-static-neutral-800", value: BG_L2 },
    TokenEntry { name: "--dsw-static-neutral-700", value: BG_L3 },
    TokenEntry { name: "--dsw-static-neutral-600", value: SELECTION },
    TokenEntry { name: "--dsw-static-neutral-550", value: COMMENT },
    TokenEntry { name: "--dsw-static-neutral-00", value: FG },
    TokenEntry { name: "--dsw-static-green-900", value: DIFF_ADDED_BG },
    TokenEntry { name: "--dsw-static-green-500", value: GREEN },
    TokenEntry { name: "--dsw-static-green-400", value: GREEN },
    TokenEntry { name: "--dsw-static-green-500-a12", value: "rgba(80, 250, 123, 0.14)" },
    TokenEntry { name: "--dsw-static-amber-900", value: WARN_BG },
    TokenEntry { name: "--dsw-static-amber-600", value: ORANGE },
    TokenEntry { name: "--dsw-static-amber-500", value: ORANGE },
    TokenEntry { name: "--dsw-static-amber-400", value: YELLOW },
    TokenEntry { name: "--dsw-static-red-400", value: RED },
    TokenEntry { name: "--dsw-static-red-500", value: RED },
    TokenEntry { name: "--dsw-static-red-400-a12", value: "rgba(255, 119, 119, 0.16)" },
    TokenEntry { name: "--dsw-static-violet-400", value: PURPLE },
    TokenEntry { name: "--dsw-static-blue-300", value: CYAN },
    TokenEntry { name: "--dsw-static-blue-400", value: PURPLE },
    TokenEntry { name: "--dsw-static-blue-450", value: CYAN },
    TokenEntry { name: "--dsw-static-blue-500", value: PURPLE },
    TokenEntry { name: "--dsw-static-deepseek-800", value: BUSINESS_BG },
    TokenEntry { name: "--dsw-static-deepseek-400", value: PURPLE },
    TokenEntry { name: "--dsw-static-deepseek-450", value: PURPLE },
    TokenEntry { name: "--dsw-static-deepseek-500", value: PINK },
];

/// Official Dracula syntax highlighting for shiki css-variables code blocks.
pub const SHIKI_TOKENS: &[TokenEntry] = &[
    TokenEntry { name: "--shiki-foreground", value: FG },
    TokenEntry { name: "--shiki-background", value: BG_DEEP },
    TokenEntry { name: "--shiki-token-constant", value: PURPLE },
    TokenEntry { name: "--shiki-token-string", value: YELLOW },
    TokenEntry { name: "--shiki-token-string-expression", value: YELLOW },
    TokenEntry { name: "--shiki-token-comment", value: COMMENT_BRIGHT },
    TokenEntry { name: "--shiki-token-keyword", value: PINK },
    TokenEntry { name: "--shiki-token-parameter", value: ORANGE },
    TokenEntry { name: "--shiki-token-function", value: GREEN },
    TokenEntry { name: "--shiki-token-punctuation", value: FG },
    TokenEntry { name: "--shiki-token-link", value: CYAN },
];

/// Browser surfaces outside CSS variables, strictly scoped to dark mode.
pub const SURFACE_STYLE: &str = concat!(
    "body[data-ds-dark-theme]::selection, body[data-ds-dark-theme] ::selection {\n",
    "  background: rgba(189, 147, 249, 0.34);\n",
    "  color: #f8f8f2;\n",
    "}\n",
    "body[data-ds-dark-theme] {\n",
    "  caret-color: #ff79c6;\n",
    "}\n",
    "body[data-ds-dark-theme] a {\n",
    "  text-underline-offset: 0.18em;\n",
    "}"
);

/// Total number of verified dark-mode tokens (`ALIAS_TOKENS + RAMP_TOKENS + SHIKI_TOKENS`).
pub const TOKEN_COUNT: usize = ALIAS_TOKENS.len() + RAMP_TOKENS.len() + SHIKI_TOKENS.len();

/// Iterate over all verified dark-mode tokens in canonical order.
pub fn all_tokens() -> impl Iterator<Item = TokenEntry> {
    ALIAS_TOKENS
        .iter()
        .chain(RAMP_TOKENS.iter())
        .chain(SHIKI_TOKENS.iter())
        .copied()
}

/// Look up a token value by CSS custom property name.
pub fn token_value(name: &str) -> Option<&'static str> {
    all_tokens().find(|t| t.name == name).map(|t| t.value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn palette_and_token_counts_and_uniqueness() {
        assert_eq!(PALETTE.len(), 32);
        assert_eq!(TOKEN_COUNT, 167);
        assert_eq!(all_tokens().count(), 167);

        let mut palette_keys = HashSet::new();
        for entry in PALETTE {
            assert!(palette_keys.insert(entry.name), "duplicate palette key: {}", entry.name);
            assert!(entry.value.starts_with('#') && entry.value.len() == 7, "invalid hex: {}", entry.value);
        }

        let mut token_keys = HashSet::new();
        for entry in all_tokens() {
            assert!(token_keys.insert(entry.name), "duplicate token key: {}", entry.name);
            assert!(entry.name.starts_with("--"), "token must start with --: {}", entry.name);
            assert!(!entry.value.trim().is_empty(), "empty value for {}", entry.name);
        }
    }
}
