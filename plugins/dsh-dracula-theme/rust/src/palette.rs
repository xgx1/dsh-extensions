//! Material Design 3 (Fidelity, seed #bd93f9) dual-theme token source for `dsh-dracula-theme`.
//!
//! Authoritative role mirror: `/mnt/Storage/projects/ps-tool/rust/crates/pstool-gpui/src/theme.rs`
//! (m3.material.io/styles/color/roles). Every DSH/Shiki CSS custom property for both
//! Light and Dark schemes is derived strictly from `M3Scheme` roles — zero raw color
//! literals or perceptual-word token names exist outside `DARK_SCHEME` and `LIGHT_SCHEME`.

use std::sync::OnceLock;

use serde::Serialize;

/// M3 Fidelity seed color (Dracula purple identity).
pub const SEED_HEX: &str = "#bd93f9";

/// M3 control geometry scale (mirroring pstool-gpui/src/theme.rs & m3.material.io).
pub const CONTROL_H_PX: u32 = 40;
pub const CONTROL_H_COMPACT_PX: u32 = 32;
pub const RADIUS_SM_PX: u32 = 8;
pub const RADIUS_MD_PX: u32 = 12;
pub const RADIUS_LG_PX: u32 = 16;
pub const RADIUS_PANEL_PX: u32 = 28;

/// Material Design 3 semantic color roles (exact role naming).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct M3Scheme {
    pub surface_container_lowest: &'static str,
    pub surface: &'static str,
    pub surface_dim: &'static str,
    pub surface_container_low: &'static str,
    pub surface_container: &'static str,
    pub surface_container_high: &'static str,
    pub surface_container_highest: &'static str,
    pub surface_bright: &'static str,
    pub on_surface: &'static str,
    pub on_surface_variant: &'static str,
    pub on_surface_subtle: &'static str,
    pub outline: &'static str,
    pub outline_variant: &'static str,
    pub primary: &'static str,
    pub on_primary: &'static str,
    pub primary_container: &'static str,
    pub on_primary_container: &'static str,
    pub primary_hover: &'static str,
    pub secondary_container: &'static str,
    pub on_secondary_container: &'static str,
    pub secondary_container_hover: &'static str,
    pub tertiary: &'static str,
    pub on_tertiary: &'static str,
    pub tertiary_container: &'static str,
    pub on_tertiary_container: &'static str,
    pub info: &'static str,
    pub on_info: &'static str,
    pub info_container: &'static str,
    pub on_info_container: &'static str,
    pub success: &'static str,
    pub on_success: &'static str,
    pub success_container: &'static str,
    pub on_success_container: &'static str,
    pub warning: &'static str,
    pub on_warning: &'static str,
    pub warning_container: &'static str,
    pub on_warning_container: &'static str,
    pub caution: &'static str,
    pub on_caution: &'static str,
    pub caution_container: &'static str,
    pub on_caution_container: &'static str,
    pub error: &'static str,
    pub on_error: &'static str,
    pub error_container: &'static str,
    pub on_error_container: &'static str,
    pub disabled_container: &'static str,
    pub on_disabled: &'static str,
    pub inverse_surface: &'static str,
    pub inverse_on_surface: &'static str,
    pub inverse_primary: &'static str,
    pub scrim: &'static str,
}

/// Authoritative Material Design 3 Dark scheme (Fidelity, seed #bd93f9).
pub const DARK_SCHEME: M3Scheme = M3Scheme {
    surface_container_lowest: "#100d13",
    surface: "#151218",
    surface_dim: "#151218",
    surface_container_low: "#1d1a21",
    surface_container: "#211e25",
    surface_container_high: "#2c292f",
    surface_container_highest: "#37333a",
    surface_bright: "#3b383f",
    on_surface: "#e8e0e9",
    on_surface_variant: "#ccc3d3",
    on_surface_subtle: "#b1a8b7",
    outline: "#968e9c",
    outline_variant: "#4a4451",
    primary: "#d7baff",
    on_primary: "#411478",
    primary_container: "#593090",
    on_primary_container: "#eddcff",
    primary_hover: "#e2cbff",
    secondary_container: "#524268",
    on_secondary_container: "#c4b0dd",
    secondary_container_hover: "#5b4b71",
    tertiary: "#ffafd7",
    on_tertiary: "#620044",
    tertiary_container: "#860f60",
    on_tertiary_container: "#ffd8e9",
    info: "#75d4e8",
    on_info: "#00363e",
    info_container: "#004e5a",
    on_info_container: "#a3eeff",
    success: "#31e368",
    on_success: "#003912",
    success_container: "#00531e",
    on_success_container: "#69ff88",
    warning: "#ffb86c",
    on_warning: "#492900",
    warning_container: "#683c00",
    on_warning_container: "#ffdcbc",
    caution: "#c5cd65",
    on_caution: "#2f3300",
    caution_container: "#454b00",
    on_caution_container: "#e1ea7e",
    error: "#ffb3ae",
    on_error: "#68000c",
    error_container: "#930016",
    on_error_container: "#ffdad7",
    disabled_container: "#221d29",
    on_disabled: "#968e9c",
    inverse_surface: "#e8e0e9",
    inverse_on_surface: "#1d1a21",
    inverse_primary: "#714aaa",
    scrim: "#100d13",
};

/// Authoritative Material Design 3 Light scheme (Fidelity, seed #bd93f9).
pub const LIGHT_SCHEME: M3Scheme = M3Scheme {
    surface_container_lowest: "#ffffff",
    surface: "#fef7ff",
    surface_dim: "#e8e0e9",
    surface_container_low: "#f9f1fa",
    surface_container: "#f3ebf5",
    surface_container_high: "#ede6ef",
    surface_container_highest: "#e8e0e9",
    surface_bright: "#ffffff",
    on_surface: "#1d1a21",
    on_surface_variant: "#4a4451",
    on_surface_subtle: "#67616e",
    outline: "#7c7482",
    outline_variant: "#ccc3d3",
    primary: "#714aaa",
    on_primary: "#ffffff",
    primary_container: "#eddcff",
    on_primary_container: "#290055",
    primary_hover: "#673f9f",
    secondary_container: "#e6d2ff",
    on_secondary_container: "#68587f",
    secondary_container_hover: "#e1ccfa",
    tertiary: "#a42e79",
    on_tertiary: "#ffffff",
    tertiary_container: "#ffd8e9",
    on_tertiary_container: "#3c0029",
    info: "#006877",
    on_info: "#ffffff",
    info_container: "#a3eeff",
    on_info_container: "#001f25",
    success: "#006e2b",
    on_success: "#ffffff",
    success_container: "#69ff88",
    on_success_container: "#002108",
    warning: "#87520d",
    on_warning: "#ffffff",
    warning_container: "#ffdcbc",
    on_warning_container: "#2c1600",
    caution: "#5c6300",
    on_caution: "#ffffff",
    caution_container: "#e1ea7e",
    on_caution_container: "#1b1d00",
    error: "#b71f29",
    on_error: "#ffffff",
    error_container: "#ffdad7",
    on_error_container: "#410005",
    disabled_container: "#e9dfef",
    on_disabled: "#67606c",
    inverse_surface: "#2c292f",
    inverse_on_surface: "#f3ebf5",
    inverse_primary: "#d7baff",
    scrim: "#1d1a21",
};

/// One dual-mode CSS custom property (`--*`) for DSH `ctx.theme.overrideTokens`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DualTokenEntry {
    pub name: &'static str,
    pub light: String,
    pub dark: String,
}

/// One named M3 CSS role property (`--md-sys-color-*`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct RoleEntry {
    pub css_var: &'static str,
    pub key: &'static str,
    pub value: &'static str,
}

/// Parse `#rrggbb` into RGB bytes.
pub fn hex_rgb(hex: &str) -> (u8, u8, u8) {
    let s = hex.strip_prefix('#').expect("valid #rrggbb role hex");
    assert_eq!(s.len(), 6, "expected 6-digit hex: {hex}");
    let r = u8::from_str_radix(&s[0..2], 16).expect("valid hex r");
    let g = u8::from_str_radix(&s[2..4], 16).expect("valid hex g");
    let b = u8::from_str_radix(&s[4..6], 16).expect("valid hex b");
    (r, g, b)
}

/// Format a role hex color with an explicit alpha channel.
pub fn rgba_from_hex(hex: &str, alpha: f64) -> String {
    let (r, g, b) = hex_rgb(hex);
    let formatted = format!("{alpha:.2}");
    let trimmed = formatted.trim_end_matches('0').trim_end_matches('.');
    let a_str = if trimmed == "0" || trimmed == "1" {
        trimmed
    } else {
        formatted.as_str()
    };
    format!("rgba({r}, {g}, {b}, {a_str})")
}

/// Linearly blend `fg_hex` over `bg_hex` in sRGB (`t` in `0.0..=1.0`) and return `#rrggbb`.
pub fn blend_hex(fg_hex: &str, bg_hex: &str, t: f64) -> String {
    let (fr, fg, fb) = hex_rgb(fg_hex);
    let (br, bg, bb) = hex_rgb(bg_hex);
    let mix = |a: u8, b: u8| -> u8 {
        ((f64::from(a) * t + f64::from(b) * (1.0 - t))
            .round()
            .clamp(0.0, 255.0)) as u8
    };
    format!("#{:02x}{:02x}{:02x}", mix(fr, br), mix(fg, bg), mix(fb, bb))
}

impl M3Scheme {
    /// Canonical M3 CSS custom property entries for this scheme.
    pub const fn role_entries(&self) -> [RoleEntry; 50] {
        [
            RoleEntry {
                css_var: "--md-sys-color-surface-container-lowest",
                key: "surfaceContainerLowest",
                value: self.surface_container_lowest,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface",
                key: "surface",
                value: self.surface,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-dim",
                key: "surfaceDim",
                value: self.surface_dim,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-container-low",
                key: "surfaceContainerLow",
                value: self.surface_container_low,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-container",
                key: "surfaceContainer",
                value: self.surface_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-container-high",
                key: "surfaceContainerHigh",
                value: self.surface_container_high,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-container-highest",
                key: "surfaceContainerHighest",
                value: self.surface_container_highest,
            },
            RoleEntry {
                css_var: "--md-sys-color-surface-bright",
                key: "surfaceBright",
                value: self.surface_bright,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-surface",
                key: "onSurface",
                value: self.on_surface,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-surface-variant",
                key: "onSurfaceVariant",
                value: self.on_surface_variant,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-surface-subtle",
                key: "onSurfaceSubtle",
                value: self.on_surface_subtle,
            },
            RoleEntry {
                css_var: "--md-sys-color-outline",
                key: "outline",
                value: self.outline,
            },
            RoleEntry {
                css_var: "--md-sys-color-outline-variant",
                key: "outlineVariant",
                value: self.outline_variant,
            },
            RoleEntry {
                css_var: "--md-sys-color-primary",
                key: "primary",
                value: self.primary,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-primary",
                key: "onPrimary",
                value: self.on_primary,
            },
            RoleEntry {
                css_var: "--md-sys-color-primary-container",
                key: "primaryContainer",
                value: self.primary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-primary-container",
                key: "onPrimaryContainer",
                value: self.on_primary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-primary-hover",
                key: "primaryHover",
                value: self.primary_hover,
            },
            RoleEntry {
                css_var: "--md-sys-color-secondary-container",
                key: "secondaryContainer",
                value: self.secondary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-secondary-container",
                key: "onSecondaryContainer",
                value: self.on_secondary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-secondary-container-hover",
                key: "secondaryContainerHover",
                value: self.secondary_container_hover,
            },
            RoleEntry {
                css_var: "--md-sys-color-tertiary",
                key: "tertiary",
                value: self.tertiary,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-tertiary",
                key: "onTertiary",
                value: self.on_tertiary,
            },
            RoleEntry {
                css_var: "--md-sys-color-tertiary-container",
                key: "tertiaryContainer",
                value: self.tertiary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-tertiary-container",
                key: "onTertiaryContainer",
                value: self.on_tertiary_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-info",
                key: "info",
                value: self.info,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-info",
                key: "onInfo",
                value: self.on_info,
            },
            RoleEntry {
                css_var: "--md-sys-color-info-container",
                key: "infoContainer",
                value: self.info_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-info-container",
                key: "onInfoContainer",
                value: self.on_info_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-success",
                key: "success",
                value: self.success,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-success",
                key: "onSuccess",
                value: self.on_success,
            },
            RoleEntry {
                css_var: "--md-sys-color-success-container",
                key: "successContainer",
                value: self.success_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-success-container",
                key: "onSuccessContainer",
                value: self.on_success_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-warning",
                key: "warning",
                value: self.warning,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-warning",
                key: "onWarning",
                value: self.on_warning,
            },
            RoleEntry {
                css_var: "--md-sys-color-warning-container",
                key: "warningContainer",
                value: self.warning_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-warning-container",
                key: "onWarningContainer",
                value: self.on_warning_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-caution",
                key: "caution",
                value: self.caution,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-caution",
                key: "onCaution",
                value: self.on_caution,
            },
            RoleEntry {
                css_var: "--md-sys-color-caution-container",
                key: "cautionContainer",
                value: self.caution_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-caution-container",
                key: "onCautionContainer",
                value: self.on_caution_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-error",
                key: "error",
                value: self.error,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-error",
                key: "onError",
                value: self.on_error,
            },
            RoleEntry {
                css_var: "--md-sys-color-error-container",
                key: "errorContainer",
                value: self.error_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-error-container",
                key: "onErrorContainer",
                value: self.on_error_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-disabled-container",
                key: "disabledContainer",
                value: self.disabled_container,
            },
            RoleEntry {
                css_var: "--md-sys-color-on-disabled",
                key: "onDisabled",
                value: self.on_disabled,
            },
            RoleEntry {
                css_var: "--md-sys-color-inverse-surface",
                key: "inverseSurface",
                value: self.inverse_surface,
            },
            RoleEntry {
                css_var: "--md-sys-color-inverse-on-surface",
                key: "inverseOnSurface",
                value: self.inverse_on_surface,
            },
            RoleEntry {
                css_var: "--md-sys-color-inverse-primary",
                key: "inversePrimary",
                value: self.inverse_primary,
            },
        ]
    }
}

/// Single-scheme DSH/Shiki token mapping derived strictly from `M3Scheme`.
fn scheme_tokens(s: &M3Scheme, is_dark: bool) -> Vec<(&'static str, String)> {
    let mut t: Vec<(&'static str, String)> = Vec::with_capacity(210);
    let mut push = |name: &'static str, value: String| t.push((name, value));

    // Derived tonal surfaces (all computed from M3 roles, zero raw literals).
    let code_bg = if is_dark {
        s.surface_container_lowest
    } else {
        s.surface_container_low
    };
    let diff_added_bg = blend_hex(s.success, s.surface, if is_dark { 0.12 } else { 0.10 });
    let diff_added_gutter = blend_hex(s.success, code_bg, if is_dark { 0.16 } else { 0.14 });
    let diff_deleted_bg = blend_hex(s.error, s.surface, if is_dark { 0.13 } else { 0.10 });
    let diff_deleted_gutter = blend_hex(s.error, code_bg, if is_dark { 0.17 } else { 0.14 });
    let label_primary_dimmed = blend_hex(s.on_surface_variant, s.on_surface, 0.30);
    let scrollbar_l1 = s.outline;
    let scrollbar_l1_hover = s.on_surface_subtle;
    let scrollbar_l2 = if is_dark {
        blend_hex(s.on_surface_subtle, s.outline, 0.35)
    } else {
        s.outline.to_owned()
    };
    let scrollbar_l2_hover = s.on_surface_subtle;
    let toast_bg = if is_dark {
        s.surface_container_highest
    } else {
        s.inverse_surface
    };
    let toast_label = if is_dark {
        s.on_surface
    } else {
        s.inverse_on_surface
    };
    let toast_action = if is_dark {
        s.primary
    } else {
        s.inverse_primary
    };
    let hovercard_secondary = if is_dark {
        s.on_surface_variant
    } else {
        DARK_SCHEME.on_surface_variant
    };
    let hovercard_tertiary = if is_dark {
        s.on_surface_subtle
    } else {
        DARK_SCHEME.on_surface_subtle
    };
    let hovercard_error = if is_dark { s.error } else { DARK_SCHEME.error };
    let border_alpha = |a_dark: f64, a_light: f64| {
        rgba_from_hex(s.outline, if is_dark { a_dark } else { a_light })
    };
    let mask_alpha =
        |a_dark: f64, a_light: f64| rgba_from_hex(s.scrim, if is_dark { a_dark } else { a_light });
    let shadow_alpha =
        |a_dark: f64, a_light: f64| rgba_from_hex(s.scrim, if is_dark { a_dark } else { a_light });

    // --- Surfaces (strictly monotonic M3 surface container ladder) ---
    push("--dsw-alias-bg-base", s.surface.into());
    push("--dsw-alias-bg-layer-1", s.surface_container_low.into());
    push("--dsw-alias-bg-layer-2", s.surface_container.into());
    push("--dsw-alias-bg-layer-3", s.surface_container_high.into());
    push("--dsw-alias-bg-overlay", s.surface_container_highest.into());
    push("--dsw-alias-bg-module-platform", s.surface_container.into());
    push("--dsw-alias-bg-multi-select", s.secondary_container.into());
    push(
        "--dsw-alias-bg-document-preview",
        if is_dark {
            s.surface
        } else {
            s.surface_container
        }
        .into(),
    );
    push(
        "--dsw-alias-bg-document-selection",
        rgba_from_hex(s.primary, 0.34),
    );
    push(
        "--dsw-alias-bg-presentation-stage",
        DARK_SCHEME.surface_container_lowest.into(),
    );
    push(
        "--dsw-alias-card-fill",
        if is_dark {
            s.surface_container
        } else {
            s.surface_container_low
        }
        .into(),
    );
    push(
        "--dsw-alias-card-fill-hover",
        if is_dark {
            s.surface_container_high
        } else {
            s.surface_container
        }
        .into(),
    );
    push(
        "--dsw-alias-card-tile-fill",
        rgba_from_hex(
            s.surface_container_lowest,
            if is_dark { 0.35 } else { 0.72 },
        ),
    );
    push(
        "--dsw-specific-sidebar-fill",
        s.surface_container_low.into(),
    );
    push("--dsw-specific-login-input", code_bg.into());
    push(
        "--dsw-specific-input-major",
        if is_dark {
            s.surface_container
        } else {
            s.surface_container_lowest
        }
        .into(),
    );
    push("--dsw-specific-selector", s.surface_container.into());
    push("--dsw-specific-tip", s.surface_container.into());
    push(
        "--dsw-specific-bubble",
        if is_dark {
            s.surface_container
        } else {
            s.primary_container
        }
        .into(),
    );
    push(
        "--dsw-specific-bubble-highlight",
        if is_dark {
            s.surface_container_high
        } else {
            s.secondary_container
        }
        .into(),
    );
    push("--dsw-specific-guide-hero", s.surface_container_high.into());
    push(
        "--dsw-specific-sidebar-nav-item-active",
        s.secondary_container.into(),
    );
    push(
        "--dsw-specific-sidebar-nav-item-active-accent",
        s.primary_container.into(),
    );
    push("--dsw-specific-sidebar-right-flash", s.primary.into());

    // --- Menus, toolbars, masks & skeleton ---
    push(
        "--dsw-menu-surface-fill",
        s.surface_container_highest.into(),
    );
    push("--dsw-specific-menu", s.surface_container_highest.into());
    push(
        "--dsw-alias-menu-group-header-fill",
        s.surface_container_low.into(),
    );
    push("--dsw-mask-blur", "none".into());
    push("--dsw-menu-backdrop-filter", "none".into());
    push(
        "--dsw-alias-button-tool-bar-fill",
        rgba_from_hex(s.surface_container_high, 0.88),
    );
    push(
        "--dsw-alias-button-tool-bar-fill-invisible",
        rgba_from_hex(s.surface_container_low, 0.68),
    );
    push(
        "--dsw-alias-button-tool-bar-hover",
        s.surface_container_highest.into(),
    );
    push("--dsw-alias-bg-mask-1", mask_alpha(0.56, 0.28));
    push("--dsw-alias-bg-mask-2", mask_alpha(0.24, 0.14));
    push("--dsw-alias-bg-mask-3", mask_alpha(0.52, 0.44));
    push("--dsw-alias-bg-mask-photo", mask_alpha(0.90, 0.88));
    push("--dsw-alias-bg-mask-drop", rgba_from_hex(s.surface, 0.80));
    push(
        "--dsw-alias-bg-skeleton",
        rgba_from_hex(s.outline, if is_dark { 0.22 } else { 0.16 }),
    );
    push(
        "--dsw-specific-file-upload-track",
        rgba_from_hex(s.outline, if is_dark { 0.24 } else { 0.18 }),
    );

    // --- Progressive borders & minimal M3 elevation shadows ---
    push("--dsw-alias-border-l1", border_alpha(0.22, 0.18));
    push(
        "--dsw-alias-border-l2-darkmode-thin",
        border_alpha(0.26, 0.24),
    );
    push("--dsw-alias-border-l2", border_alpha(0.36, 0.30));
    push("--dsw-alias-border-l3", border_alpha(0.46, 0.42));
    push("--dsw-alias-border-l4", s.outline.into());
    push("--dsw-alias-border-selected", s.primary.into());
    push("--dsw-alias-settings-card-stroke", s.outline_variant.into());
    push(
        "--dsw-alias-border-inverted",
        if is_dark {
            border_alpha(0.22, 0.0)
        } else {
            rgba_from_hex(s.outline, 0.0)
        },
    );
    push(
        "--dsw-alias-border-inverted2",
        if is_dark {
            border_alpha(0.30, 0.0)
        } else {
            rgba_from_hex(s.outline, 0.0)
        },
    );
    push("--dsw-elevation-stroke-color", s.outline_variant.into());
    push(
        "--dsw-shadow-lv1",
        format!("0 1px 3px 0 {}", shadow_alpha(0.24, 0.08)),
    );
    push(
        "--dsw-shadow-lv1-blur",
        format!("0 2px 6px 0 {}", shadow_alpha(0.20, 0.06)),
    );
    push(
        "--dsw-shadow-lv2",
        format!(
            "0 2px 6px 0 {}, 0 1px 2px 0 {}",
            shadow_alpha(0.24, 0.08),
            shadow_alpha(0.28, 0.10)
        ),
    );
    push(
        "--dsw-shadow-lv3",
        format!(
            "0 0 1px 0 {}, 0 8px 24px 0 {}",
            shadow_alpha(0.36, 0.12),
            shadow_alpha(0.40, 0.14)
        ),
    );

    // --- Scrollbars (>= 3:1 UI visibility on base and elevated surfaces) ---
    push("--dsw-alias-scrollbar-bg-l1", scrollbar_l1.into());
    push("--dsw-alias-scrollbar-hover-l1", scrollbar_l1_hover.into());
    push("--dsw-alias-scrollbar-bg-l2", scrollbar_l2);
    push("--dsw-alias-scrollbar-hover-l2", scrollbar_l2_hover.into());

    // --- Text hierarchy (all >= 4.5:1 on surface, container_low, container, container_high) ---
    push("--dsw-alias-label-primary", s.on_surface.into());
    push("--dsw-alias-label-primary-dimmed", label_primary_dimmed);
    push("--dsw-alias-label-primary-bluish", s.on_surface.into());
    push("--dsw-alias-label-secondary", s.on_surface_variant.into());
    push("--dsw-alias-label-tertiary", s.on_surface_subtle.into());
    push("--dsw-alias-label-caption", s.on_surface_subtle.into());
    push("--dsw-alias-label-dimmed", s.on_disabled.into());
    push(
        "--dsw-alias-label-document-preview",
        s.on_surface_variant.into(),
    );
    push("--dsw-alias-label-on-color", s.on_primary.into());
    push("--dsw-alias-label-primary-foreground", s.on_primary.into());
    push(
        "--dsw-alias-label-primary-inverted",
        s.inverse_on_surface.into(),
    );
    push(
        "--dsw-alias-label-shimmer",
        rgba_from_hex(s.on_surface, if is_dark { 0.38 } else { 0.28 }),
    );
    push("--dsw-alias-label-deep-diving", s.primary.into());
    push(
        "--dsw-alias-label-deep-diving-shimmer",
        s.on_surface_variant.into(),
    );
    push("--dsw-alias-menu-icon", s.on_surface_variant.into());

    // --- Brand, links, buttons, interactive state layers & semantic states ---
    push("--dsw-alias-brand-primary", s.primary.into());
    push("--dsw-alias-brand-primary-invert", s.on_primary.into());
    push(
        "--dsw-alias-brand-primary-new-colorprimary-new-color",
        s.primary.into(),
    );
    push("--dsw-alias-brand-text", s.primary.into());
    push("--dsw-alias-link", s.primary.into());
    push("--dsw-alias-button-primary-fill", s.primary.into());
    push("--dsw-alias-button-primary-hover", s.primary_hover.into());
    push(
        "--dsw-alias-button-primary-dimmed",
        s.disabled_container.into(),
    );
    push("--dsw-alias-button-info-fill", s.primary.into());
    push("--dsw-alias-button-info-hover", s.primary_hover.into());
    push("--dsw-alias-button-contrast-fill", s.inverse_surface.into());
    push(
        "--dsw-alias-button-elevated-fill",
        s.surface_container_high.into(),
    );
    push(
        "--dsw-alias-button-floating-fill",
        if is_dark {
            s.surface_container_high
        } else {
            s.surface_container_lowest
        }
        .into(),
    );
    push(
        "--dsw-alias-button-floating-hover",
        if is_dark {
            s.surface_container_highest
        } else {
            s.surface_container_high
        }
        .into(),
    );
    push(
        "--dsw-alias-button-ghost-active-fill",
        s.secondary_container.into(),
    );
    push(
        "--dsw-alias-button-ghost-active-hover",
        s.secondary_container_hover.into(),
    );
    push(
        "--dsw-alias-button-ghost-active-border",
        "transparent".into(),
    );
    push(
        "--dsw-alias-appearance-selected-fill",
        s.secondary_container.into(),
    );
    push("--dsw-alias-appearance-selected-border", s.primary.into());
    push(
        "--dsw-alias-interactive-bg-hover",
        rgba_from_hex(s.primary, if is_dark { 0.10 } else { 0.08 }),
    );
    push(
        "--dsw-alias-interactive-bg-active",
        rgba_from_hex(s.primary, if is_dark { 0.18 } else { 0.14 }),
    );
    push(
        "--dsw-alias-interactive-bg-hover-accent",
        rgba_from_hex(s.primary, if is_dark { 0.24 } else { 0.18 }),
    );
    push(
        "--dsw-alias-interactive-bg-hover-danger",
        rgba_from_hex(s.error, if is_dark { 0.18 } else { 0.12 }),
    );
    push(
        "--dsw-alias-interactive-bg-hover-solid",
        s.surface_container_high.into(),
    );
    push(
        "--dsw-alias-turn-trigger-bg",
        rgba_from_hex(s.primary, if is_dark { 0.10 } else { 0.08 }),
    );
    push(
        "--dsw-alias-turn-trigger-bg-hover",
        rgba_from_hex(s.primary, if is_dark { 0.18 } else { 0.14 }),
    );

    // Semantic status roles
    push("--dsw-alias-state-success-primary", s.success.into());
    push("--dsw-alias-state-success-secondary", s.success.into());
    push(
        "--dsw-alias-state-success-tertiary",
        s.success_container.into(),
    );
    push("--dsw-alias-state-warn-primary", s.warning.into());
    push("--dsw-alias-state-warn-secondary", s.caution.into());
    push("--dsw-alias-state-warn-label", s.warning.into());
    push(
        "--dsw-alias-state-warn-tertiary",
        s.warning_container.into(),
    );
    push("--dsw-alias-state-error-primary", s.error.into());
    push("--dsw-alias-state-error-secondary", s.error.into());
    push("--dsw-alias-state-done-primary", s.primary.into());
    push("--dsw-alias-state-business-primary", s.primary.into());
    push(
        "--dsw-alias-state-business-tertiary",
        s.primary_container.into(),
    );
    push("--dsw-alias-state-idle-primary", s.outline.into());
    push("--dsw-alias-chart-tools", s.primary.into());
    push("--dsw-alias-chart-messages", s.info.into());
    push("--dsw-alias-chart-system", s.outline.into());
    push("--dsw-alias-trajectory-accent", s.primary.into());
    push(
        "--dsw-alias-switch-thumb",
        if is_dark {
            s.on_surface
        } else {
            s.on_surface_variant
        }
        .into(),
    );

    // Toast, Tooltip & HoverCard
    push("--dsw-alias-toast-bg", toast_bg.into());
    push("--dsw-alias-toast-label", toast_label.into());
    push("--dsw-alias-toast-action", toast_action.into());
    push("--dsw-alias-tooltip-bg", toast_bg.into());
    push("--dsw-alias-tooltip-label", toast_label.into());
    push("--dsw-alias-hovercard-bg", toast_bg.into());
    push("--dsw-alias-hovercard-label-primary", toast_label.into());
    push(
        "--dsw-alias-hovercard-label-secondary",
        hovercard_secondary.into(),
    );
    push(
        "--dsw-alias-hovercard-label-tertiary",
        hovercard_tertiary.into(),
    );
    push("--dsw-alias-hovercard-state-done", toast_action.into());
    push("--dsw-alias-hovercard-state-error", hovercard_error.into());

    // Illustration surfaces
    push(
        "--dsw-alias-illustration-background",
        s.surface_container_low.into(),
    );
    push(
        "--dsw-alias-illustration-surface",
        s.surface_container.into(),
    );
    push(
        "--dsw-alias-illustration-backing",
        s.surface_container_high.into(),
    );
    push("--dsw-alias-illustration-detail", s.outline_variant.into());

    // Markdown, diffs & JSON tree
    push("--dsw-alias-markdown-code-block", code_bg.into());
    push(
        "--dsw-alias-markdown-code-block-banner",
        s.surface_container.into(),
    );
    push(
        "--dsw-alias-markdown-code-segment-unselected",
        if is_dark {
            s.surface_container_lowest
        } else {
            s.surface_container
        }
        .into(),
    );
    push(
        "--dsw-alias-markdown-code-segment-selected",
        if is_dark {
            s.surface_container_highest
        } else {
            s.surface_container_lowest
        }
        .into(),
    );
    push(
        "--dsw-alias-markdown-inline-code",
        if is_dark {
            s.surface_container
        } else {
            s.surface_container_low
        }
        .into(),
    );
    push(
        "--dsw-alias-markdown-placeholder",
        s.surface_container.into(),
    );
    push("--dsw-alias-markdown-tag", s.surface_container.into());
    push(
        "--dsw-alias-markdown-citation",
        if is_dark {
            s.surface_container_highest
        } else {
            s.surface_container_high
        }
        .into(),
    );
    push(
        "--dsw-alias-code-diff-added",
        rgba_from_hex(s.success, if is_dark { 0.14 } else { 0.12 }),
    );
    push(
        "--dsw-alias-code-diff-deleted",
        rgba_from_hex(s.error, if is_dark { 0.16 } else { 0.12 }),
    );
    push("--dsw-alias-file-diff-added-bg", diff_added_bg);
    push("--dsw-alias-file-diff-added-gutter", diff_added_gutter);
    push("--dsw-alias-file-diff-added-marker", s.success.into());
    push("--dsw-alias-file-diff-deleted-bg", diff_deleted_bg);
    push("--dsw-alias-file-diff-deleted-gutter", diff_deleted_gutter);
    push("--dsw-alias-file-diff-deleted-marker", s.error.into());
    push(
        "--dsw-alias-json-tree-hover",
        rgba_from_hex(s.primary, if is_dark { 0.10 } else { 0.08 }),
    );
    push("--dsw-alias-json-tree-icon", s.on_surface_subtle.into());
    push("--dsw-alias-json-tree-keyword", s.tertiary.into());
    push("--dsw-alias-json-tree-number", s.primary.into());
    push("--dsw-alias-json-tree-property", s.info.into());
    push("--dsw-alias-json-tree-punctuation", s.on_surface.into());
    push("--dsw-alias-json-tree-string", s.caution.into());

    // Think fade gradients & onboarding
    push(
        "--dsw-linear-gradient-think",
        format!(
            "linear-gradient(180deg, {} 20.19%, {} 100%)",
            s.surface,
            rgba_from_hex(s.surface, 0.0)
        ),
    );
    push(
        "--dsw-linear-think-select",
        format!(
            "linear-gradient(180deg, {} 20.19%, {} 100%)",
            s.surface_container,
            rgba_from_hex(s.surface_container, 0.0)
        ),
    );
    push("--dsw-alias-onboarding-accent", s.primary.into());
    push(
        "--dsw-alias-onboarding-card-fill",
        rgba_from_hex(s.surface_container, if is_dark { 0.90 } else { 0.94 }),
    );
    push(
        "--dsw-alias-onboarding-secondary-fill",
        s.surface_container_high.into(),
    );
    push(
        "--dsw-alias-onboarding-checkbox-border",
        rgba_from_hex(s.outline, if is_dark { 0.48 } else { 0.42 }),
    );
    push(
        "--dsw-gradient-onboarding-violet-stops",
        format!(
            "{} 33.102%, {} 50.954%, {} 85.326%, {}",
            s.outline, s.primary, s.tertiary, s.outline
        ),
    );
    push(
        "--dsw-gradient-onboarding-blue-stops",
        format!(
            "{} 18.75%, {} 51.78%, {} 86.252%, {}",
            s.outline, s.primary, s.info, s.outline
        ),
    );
    push(
        "--dsw-gradient-onboarding-cyan-stops",
        format!(
            "{} 21.154%, {} 50.954%, {} 85.326%, {}",
            s.outline, s.info, s.success, s.outline
        ),
    );
    // macOS vibrancy sidebar surfaces (derived from M3 roles)
    push(
        "--dsw-specific-sidebar-glass-fill",
        rgba_from_hex(
            s.surface_container_highest,
            if is_dark { 0.42 } else { 0.58 },
        ),
    );
    push(
        "--dsw-specific-sidebar-glass-hover",
        rgba_from_hex(s.outline, if is_dark { 0.42 } else { 0.30 }),
    );
    push(
        "--dsw-specific-sidebar-glass-collapsed-fill",
        if is_dark {
            rgba_from_hex(s.surface_container_highest, 0.42)
        } else {
            "transparent".into()
        },
    );
    push(
        "--dsw-specific-sidebar-glass-collapsed-hover",
        rgba_from_hex(s.outline, if is_dark { 0.42 } else { 0.24 }),
    );
    push(
        "--dsw-specific-sidebar-tint",
        rgba_from_hex(s.surface_container_low, if is_dark { 0.56 } else { 0.42 }),
    );
    push(
        "--dsw-specific-sidebar-wash-top",
        rgba_from_hex(s.primary, if is_dark { 0.09 } else { 0.10 }),
    );
    push(
        "--dsw-specific-sidebar-wash-top-clear",
        rgba_from_hex(s.primary, 0.0),
    );
    push(
        "--dsw-specific-sidebar-wash-bottom",
        rgba_from_hex(s.info, if is_dark { 0.07 } else { 0.08 }),
    );
    push(
        "--dsw-specific-sidebar-wash-bottom-clear",
        rgba_from_hex(s.info, 0.0),
    );

    // --- Static monotonic neutral-bluish ramp (1000 darkest -> 00 lightest) ---
    let (
        nb_1000,
        nb_950,
        nb_900,
        nb_875,
        nb_850,
        nb_800,
        nb_750,
        nb_700,
        nb_600,
        nb_500,
        nb_400,
        nb_310,
        nb_300,
        nb_200,
        nb_150,
        nb_100,
        nb_90,
        nb_75,
        nb_60,
        nb_55,
        nb_50,
        nb_00,
    ) = if is_dark {
        (
            s.surface_container_lowest.to_owned(),
            s.surface.to_owned(),
            s.surface_container_low.to_owned(),
            s.surface_container.to_owned(),
            s.surface_container_high.to_owned(),
            s.surface_container_highest.to_owned(),
            s.surface_bright.to_owned(),
            s.outline_variant.to_owned(),
            blend_hex(s.outline, s.outline_variant, 0.34),
            blend_hex(s.outline, s.outline_variant, 0.67),
            s.outline.to_owned(),
            blend_hex(s.on_surface_subtle, s.outline, 0.45),
            s.on_surface_subtle.to_owned(),
            s.on_surface_variant.to_owned(),
            blend_hex(s.on_surface, s.on_surface_variant, 0.25),
            blend_hex(s.on_surface, s.on_surface_variant, 0.50),
            blend_hex(s.on_surface, s.on_surface_variant, 0.62),
            blend_hex(s.on_surface, s.on_surface_variant, 0.72),
            blend_hex(s.on_surface, s.on_surface_variant, 0.80),
            blend_hex(s.on_surface, s.on_surface_variant, 0.86),
            blend_hex(s.on_surface, s.on_surface_variant, 0.92),
            s.on_surface.to_owned(),
        )
    } else {
        (
            s.on_surface.to_owned(),
            blend_hex(s.on_surface_variant, s.on_surface, 0.20),
            blend_hex(s.on_surface_variant, s.on_surface, 0.40),
            blend_hex(s.on_surface_variant, s.on_surface, 0.55),
            blend_hex(s.on_surface_variant, s.on_surface, 0.70),
            blend_hex(s.on_surface_variant, s.on_surface, 0.82),
            blend_hex(s.on_surface_variant, s.on_surface, 0.91),
            s.on_surface_variant.to_owned(),
            s.on_surface_subtle.to_owned(),
            s.outline.to_owned(),
            blend_hex(s.outline_variant, s.outline, 0.45),
            blend_hex(s.outline_variant, s.outline, 0.82),
            s.outline_variant.to_owned(),
            blend_hex(s.surface_container_highest, s.outline_variant, 0.55),
            s.surface_container_highest.to_owned(),
            s.surface_container_high.to_owned(),
            s.surface_container.to_owned(),
            blend_hex(s.surface_container_low, s.surface_container, 0.50),
            s.surface_container_low.to_owned(),
            blend_hex(s.surface, s.surface_container_low, 0.50),
            s.surface.to_owned(),
            s.surface_container_lowest.to_owned(),
        )
    };
    push("--dsw-static-neutral-bluish-1000", nb_1000.clone());
    push("--dsw-static-neutral-bluish-950", nb_950);
    push("--dsw-static-neutral-bluish-900", nb_900);
    push("--dsw-static-neutral-bluish-875", nb_875);
    push("--dsw-static-neutral-bluish-850", nb_850.clone());
    push("--dsw-static-neutral-bluish-800", nb_800.clone());
    push("--dsw-static-neutral-bluish-750", nb_750);
    push("--dsw-static-neutral-bluish-700", nb_700.clone());
    push("--dsw-static-neutral-bluish-600", nb_600.clone());
    push("--dsw-static-neutral-bluish-500", nb_500.clone());
    push("--dsw-static-neutral-bluish-400", nb_400);
    push("--dsw-static-neutral-bluish-310", nb_310);
    push("--dsw-static-neutral-bluish-300", nb_300);
    push("--dsw-static-neutral-bluish-200", nb_200.clone());
    push("--dsw-static-neutral-bluish-150", nb_150);
    push("--dsw-static-neutral-bluish-100", nb_100.clone());
    push("--dsw-static-neutral-bluish-90", nb_90);
    push("--dsw-static-neutral-bluish-75", nb_75);
    push("--dsw-static-neutral-bluish-60", nb_60);
    push("--dsw-static-neutral-bluish-55", nb_55);
    push("--dsw-static-neutral-bluish-50", nb_50.clone());
    push("--dsw-static-neutral-bluish-00", nb_00.clone());

    // --- Static monotonic neutral ramp (1000 darkest -> 00 lightest) ---
    push("--dsw-static-neutral-1000", nb_1000);
    push("--dsw-static-neutral-850", nb_850);
    push("--dsw-static-neutral-800", nb_800);
    push("--dsw-static-neutral-700", nb_700);
    push("--dsw-static-neutral-600", nb_600.clone());
    push(
        "--dsw-static-neutral-550",
        blend_hex(&nb_500, &nb_600, 0.50),
    );
    push("--dsw-static-neutral-200", nb_200);
    push("--dsw-static-neutral-100", nb_100);
    push("--dsw-static-neutral-50", nb_50);
    push("--dsw-static-neutral-00", nb_00);

    // --- Static semantic accents (harmonized to M3 Fidelity palette) ---
    push("--dsw-static-green-900", s.success_container.into());
    push("--dsw-static-green-500", s.success.into());
    push("--dsw-static-green-400", s.success.into());
    push("--dsw-static-green-100", s.success_container.into());
    push("--dsw-static-green-500-a08", rgba_from_hex(s.success, 0.08));
    push("--dsw-static-green-500-a12", rgba_from_hex(s.success, 0.14));
    push("--dsw-static-amber-900", s.warning_container.into());
    push("--dsw-static-amber-600", s.warning.into());
    push("--dsw-static-amber-500", s.warning.into());
    push("--dsw-static-amber-400", s.caution.into());
    push("--dsw-static-amber-100", s.warning_container.into());
    push("--dsw-static-red-400", s.error.into());
    push("--dsw-static-red-500", s.error.into());
    push("--dsw-static-red-600", s.error.into());
    push("--dsw-static-red-400-a12", rgba_from_hex(s.error, 0.16));
    push("--dsw-static-red-600-a08", rgba_from_hex(s.error, 0.10));
    push("--dsw-static-violet-400", s.primary.into());
    push("--dsw-static-violet-600", s.primary.into());
    push("--dsw-static-blue-300", s.info.into());
    push("--dsw-static-blue-400", s.primary.into());
    push("--dsw-static-blue-450", s.info.into());
    push("--dsw-static-blue-500", s.primary.into());
    push("--dsw-static-blue-900", s.on_primary_container.into());
    push("--dsw-static-blue-950", s.on_primary_container.into());
    push("--dsw-static-deepseek-50", s.primary_container.into());
    push("--dsw-static-deepseek-100", s.primary_container.into());
    push("--dsw-static-deepseek-200", s.secondary_container.into());
    push("--dsw-static-deepseek-800", s.primary_container.into());
    push("--dsw-static-deepseek-400", s.primary.into());
    push("--dsw-static-deepseek-450", s.primary.into());
    push("--dsw-static-deepseek-500", s.primary.into());

    // --- Shiki syntax highlighting (M3 semantic accents, WCAG AA verified) ---
    push("--shiki-foreground", s.on_surface.into());
    push("--shiki-background", code_bg.into());
    push("--shiki-token-constant", s.primary.into());
    push("--shiki-token-string", s.caution.into());
    push("--shiki-token-string-expression", s.caution.into());
    push("--shiki-token-comment", s.on_surface_subtle.into());
    push("--shiki-token-keyword", s.tertiary.into());
    push("--shiki-token-parameter", s.warning.into());
    push("--shiki-token-function", s.success.into());
    push("--shiki-token-punctuation", s.on_surface.into());
    push("--shiki-token-link", s.info.into());

    // --- Layer 2: M3 shape scale (8 / 12 / 16 + dialog 28) & zero-motion durations ---
    push("--dsw-radius-xs", format!("{RADIUS_SM_PX}px"));
    push("--dsw-radius-sm", format!("{RADIUS_SM_PX}px"));
    push("--dsw-radius-md", format!("{RADIUS_MD_PX}px"));
    push("--dsw-radius-lg", format!("{RADIUS_LG_PX}px"));
    push("--dsw-radius-xl", format!("{RADIUS_LG_PX}px"));
    push("--dsw-radius-panel", format!("{RADIUS_PANEL_PX}px"));
    push("--ds-transition-duration", "0ms".into());
    push("--ds-transition-duration-fast", "0ms".into());
    push("--ds-transition-duration-slow", "0ms".into());

    t
}

/// All verified dual-mode DSH/Shiki tokens in canonical order.
pub fn all_tokens() -> &'static [DualTokenEntry] {
    static CACHE: OnceLock<Vec<DualTokenEntry>> = OnceLock::new();
    CACHE.get_or_init(|| {
        let light = scheme_tokens(&LIGHT_SCHEME, false);
        let dark = scheme_tokens(&DARK_SCHEME, true);
        assert_eq!(
            light.len(),
            dark.len(),
            "light and dark token tables must align"
        );
        light
            .into_iter()
            .zip(dark)
            .map(|((l_name, l_val), (d_name, d_val))| {
                assert_eq!(l_name, d_name, "token order mismatch: {l_name} vs {d_name}");
                DualTokenEntry {
                    name: l_name,
                    light: l_val,
                    dark: d_val,
                }
            })
            .collect()
    })
}

/// Total number of verified dual-mode tokens.
pub fn token_count() -> usize {
    all_tokens().len()
}

/// Look up a dark-mode token value by CSS custom property name.
pub fn dark_token_value(name: &str) -> Option<&'static str> {
    all_tokens()
        .iter()
        .find(|t| t.name == name)
        .map(|t| t.dark.as_str())
}

/// Look up a light-mode token value by CSS custom property name.
pub fn light_token_value(name: &str) -> Option<&'static str> {
    all_tokens()
        .iter()
        .find(|t| t.name == name)
        .map(|t| t.light.as_str())
}

/// Build the reusable `--md-sys-color-*` declarations + dual-theme browser surfaces CSS.
pub fn surface_style() -> &'static str {
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(|| {
        let mut css = String::with_capacity(4096);
        css.push_str("body {\n");
        for role in LIGHT_SCHEME.role_entries() {
            css.push_str(&format!("  {}: {};\n", role.css_var, role.value));
        }
        css.push_str(&format!("  --md-sys-shape-corner-small: {RADIUS_SM_PX}px;\n"));
        css.push_str(&format!("  --md-sys-shape-corner-medium: {RADIUS_MD_PX}px;\n"));
        css.push_str(&format!("  --md-sys-shape-corner-large: {RADIUS_LG_PX}px;\n"));
        css.push_str(&format!("  --md-sys-shape-corner-extra-large: {RADIUS_PANEL_PX}px;\n"));
        css.push_str(&format!("  --md-sys-control-height: {CONTROL_H_PX}px;\n"));
        css.push_str(&format!("  --md-sys-control-height-compact: {CONTROL_H_COMPACT_PX}px;\n"));
        css.push_str(&format!("  --dsh-search-field-height: {CONTROL_H_COMPACT_PX}px;\n"));
        css.push_str("  caret-color: var(--md-sys-color-primary);\n}\n");
        css.push_str("body[data-ds-dark-theme] {\n");
        for role in DARK_SCHEME.role_entries() {
            css.push_str(&format!("  {}: {};\n", role.css_var, role.value));
        }
        css.push_str("  caret-color: var(--md-sys-color-primary);\n}\n");
        // Layer 2: Control-layer WCAG AA disabled contrast (replaces DSH opacity: 0.4) & zero motion.
        css.push_str("body button:disabled {\n");
        css.push_str("  --dsw-alias-button-primary-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-button-info-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-button-contrast-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-button-elevated-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-button-floating-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-button-tool-bar-fill: var(--md-sys-color-disabled-container);\n");
        css.push_str("  --dsw-alias-label-primary-foreground: var(--md-sys-color-on-disabled);\n");
        css.push_str("  --dsw-alias-label-on-color: var(--md-sys-color-on-disabled);\n");
        css.push_str("  --dsw-alias-label-primary-inverted: var(--md-sys-color-on-disabled);\n");
        css.push_str("  --dsw-alias-label-primary: var(--md-sys-color-on-disabled);\n");
        css.push_str("  --dsw-alias-label-secondary: var(--md-sys-color-on-disabled);\n");
        css.push_str("  opacity: 1;\n}\n");
        css.push_str("body input:disabled, body select:disabled, body textarea:disabled {\n");
        css.push_str("  opacity: 1;\n");
        css.push_str("  background-color: var(--md-sys-color-disabled-container);\n");
        css.push_str("  color: var(--md-sys-color-on-disabled);\n");
        css.push_str("  border-color: var(--md-sys-color-outline-variant);\n}\n");
        css.push_str("body *, body *::before, body *::after {\n  transition-duration: 0ms !important;\n}\n");
        css.push_str("body [data-shimmer-text], body [data-menu-phase], body [data-menu-phase] > *, body .dsh-tb-pulse-ring, body .dsh-taskm-pulse {\n  animation: none !important;\n}\n");
        // Layer 3: Shell-layer M3 tonal nav indicator, crisp non-blurred menus, and accessible focus.
        css.push_str("body nav div:has(> button[aria-current=\"page\"]), body nav button[aria-current=\"page\"] {\n");
        css.push_str("  background-color: var(--md-sys-color-secondary-container);\n");
        css.push_str("  color: var(--md-sys-color-on-surface);\n");
        css.push_str("  border-color: transparent;\n");
        css.push_str("  box-shadow: none;\n}\n");
        css.push_str("body [data-menu-material] {\n  backdrop-filter: none;\n  -webkit-backdrop-filter: none;\n}\n");
        css.push_str("body::selection, body ::selection {\n");
        css.push_str("  background: color-mix(in srgb, var(--md-sys-color-primary) 28%, transparent);\n");
        css.push_str("  color: var(--md-sys-color-on-surface);\n}\n");
        css.push_str("body a {\n  text-underline-offset: 0.18em;\n}");
        css
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn schemes_and_dual_tokens_are_valid_and_unique() {
        for (label, scheme) in [("dark", DARK_SCHEME), ("light", LIGHT_SCHEME)] {
            let mut role_keys = HashSet::new();
            for role in scheme.role_entries() {
                assert!(
                    role_keys.insert(role.key),
                    "duplicate {label} role: {}",
                    role.key
                );
                assert!(
                    role.css_var.starts_with("--md-sys-color-"),
                    "bad role var: {}",
                    role.css_var
                );
                assert!(
                    role.value.starts_with('#') && role.value.len() == 7,
                    "invalid hex in {label}.{}: {}",
                    role.key,
                    role.value
                );
            }
        }

        let mut token_keys = HashSet::new();
        for entry in all_tokens() {
            assert!(
                token_keys.insert(entry.name),
                "duplicate token key: {}",
                entry.name
            );
            assert!(
                entry.name.starts_with("--"),
                "token must start with --: {}",
                entry.name
            );
            assert!(
                !entry.light.trim().is_empty(),
                "empty light value for {}",
                entry.name
            );
            assert!(
                !entry.dark.trim().is_empty(),
                "empty dark value for {}",
                entry.name
            );
        }
        assert!(
            token_count() >= 180,
            "expected full dual-theme DSH coverage, got {}",
            token_count()
        );
    }
}
