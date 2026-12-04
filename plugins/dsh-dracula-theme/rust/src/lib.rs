//! Official Dracula dark-mode design system core for `dsh-dracula-theme`.
//!
//! Owns the single source of truth for palette colors, all 167 verified DSH/Shiki
//! dark-mode CSS custom properties, WCAG 2.1 contrast & ramp-monotonicity checks,
//! DSH stylesheet coverage auditing, and deterministic JS emission.

pub mod coverage;
pub mod emit;
pub mod palette;
pub mod wcag;
