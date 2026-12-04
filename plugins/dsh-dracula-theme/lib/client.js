window.__ModuleLoader__.load({
	id: "dsh-dracula-theme",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		//#region src/client/index.js
		/**
		 * Official Dracula dark-mode design system for the DSH Web GUI.
		 *
		 * Uses `ctx.theme.overrideTokens("dsh-dracula-theme", OVERRIDES)` with
		 * `{ light: "", dark: value }` entries so Dark and System(dark) render full
		 * Dracula, Settings -> Appearance stays native, Light restores built-in
		 * light with zero leak, and dispose/HMR tears down cleanly.
		 */
		const SOURCE_ID = "dsh-dracula-theme";
		const THEME_ID = "dracula";
		const SURFACE_STYLE_ATTR = "data-dsh-dracula-surfaces";

		/** Single Dracula color source (WCAG 2.1 AA verified). */
		const PALETTE = {
			ink: "#191a21",
			bgDeep: "#21222c",
			bg: "#282a36",
			bgL1: "#2d303e",
			bgL2: "#343746",
			bgElevated: "#383b4d",
			bgL3: "#3d4052",
			selection: "#44475a",
			comment: "#6272a4",
			commentBright: "#7c8cc0",
			scrollL2: "#7382b8",
			labelDimmed: "#92a0cf",
			labelTertiary: "#9eaad4",
			labelSecondary: "#c5cde8",
			labelSubtle: "#d8dff2",
			labelPrimaryDimmed: "#e2e6f3",
			labelNearWhite: "#f0f2fa",
			fg: "#f8f8f2",
			purple: "#bd93f9",
			purpleHover: "#caa6ff",
			pink: "#ff79c6",
			cyan: "#8be9fd",
			green: "#50fa7b",
			yellow: "#f1fa8c",
			orange: "#ffb86c",
			red: "#ff7777",
			diffAddedBg: "#22362c",
			diffAddedGutter: "#1c2d25",
			diffDeletedBg: "#3d2530",
			diffDeletedGutter: "#311e27",
			warnBg: "#3b3328",
			businessBg: "#33304a",
		};

		/** Semantic dark tokens: monotonic surfaces, borders, ink, status, menus, diffs, onboarding. */
		const ALIAS_TOKENS = {
			// Surfaces: deep < base < L1 < L2 < elevated < L3 < selection
			"--dsw-alias-bg-base": PALETTE.bg,
			"--dsw-alias-bg-layer-1": PALETTE.bgL1,
			"--dsw-alias-bg-layer-2": PALETTE.bgL2,
			"--dsw-alias-bg-layer-3": PALETTE.bgL3,
			"--dsw-alias-bg-overlay": PALETTE.bgL3,
			"--dsw-alias-bg-module-platform": PALETTE.bgL2,
			"--dsw-alias-bg-multi-select": PALETTE.selection,
			"--dsw-specific-sidebar-fill": PALETTE.bgDeep,
			"--dsw-specific-login-input": PALETTE.bgDeep,
			"--dsw-specific-selector": PALETTE.bgL2,
			"--dsw-specific-tip": PALETTE.bgL2,
			"--dsw-specific-sidebar-nav-item-active-accent": PALETTE.selection,
			// Menus, toolbars, masks & skeleton (menu opacity stays crisp even with blur off)
			"--dsw-menu-surface-fill": "rgba(40, 42, 54, 0.95)",
			"--dsw-specific-menu": "rgba(40, 42, 54, 0.95)",
			"--dsw-alias-menu-group-header-fill": PALETTE.bgL1,
			"--dsw-alias-button-tool-bar-fill": "rgba(68, 71, 90, 0.72)",
			"--dsw-alias-button-tool-bar-fill-invisible": "rgba(33, 34, 44, 0.52)",
			"--dsw-alias-button-tool-bar-hover": "rgba(98, 114, 164, 0.62)",
			"--dsw-alias-bg-mask-1": "rgba(25, 26, 33, 0.56)",
			"--dsw-alias-bg-mask-2": "rgba(25, 26, 33, 0.24)",
			"--dsw-alias-bg-mask-3": "rgba(25, 26, 33, 0.52)",
			"--dsw-alias-bg-mask-photo": "rgba(25, 26, 33, 0.90)",
			"--dsw-alias-bg-mask-drop": "rgba(40, 42, 54, 0.78)",
			"--dsw-alias-bg-skeleton": "rgba(98, 114, 164, 0.22)",
			"--dsw-specific-file-upload-track": "rgba(98, 114, 164, 0.24)",
			// Progressive borders (l1 < l2-thin < l2 < l3 < l4); inverted is dark-only frame hairline
			"--dsw-alias-border-l1": "rgba(98, 114, 164, 0.24)",
			"--dsw-alias-border-l2-darkmode-thin": "rgba(98, 114, 164, 0.28)",
			"--dsw-alias-border-l2": "rgba(98, 114, 164, 0.42)",
			"--dsw-alias-border-l3": "rgba(139, 154, 204, 0.48)",
			"--dsw-alias-border-l4": PALETTE.commentBright,
			"--dsw-alias-settings-card-stroke": "rgba(98, 114, 164, 0.30)",
			"--dsw-alias-border-inverted": "rgba(98, 114, 164, 0.24)",
			"--dsw-alias-border-inverted2": "rgba(98, 114, 164, 0.32)",
			// Elevation stroke & Dracula ink shadows
			"--dsw-elevation-stroke-color": "rgba(139, 154, 204, 0.48)",
			"--dsw-shadow-lv1": "0 2px 4px 0 rgba(25, 26, 33, 0.28)",
			"--dsw-shadow-lv1-blur": "0 4px 12px 0 rgba(25, 26, 33, 0.22)",
			"--dsw-shadow-lv2": "0 4px 12px 0 rgba(25, 26, 33, 0.28), 0 2px 8px 0 rgba(25, 26, 33, 0.34)",
			"--dsw-shadow-lv3": "0 0 1px 0 rgba(25, 26, 33, 0.50), 0 0 4px 0 rgba(25, 26, 33, 0.24), 0 12px 32px 0 rgba(25, 26, 33, 0.48)",
			// Scrollbars (>= 3:1 UI visibility on base and elevated surfaces)
			"--dsw-alias-scrollbar-bg-l1": PALETTE.comment,
			"--dsw-alias-scrollbar-hover-l1": PALETTE.commentBright,
			"--dsw-alias-scrollbar-bg-l2": PALETTE.scrollL2,
			"--dsw-alias-scrollbar-hover-l2": PALETTE.labelTertiary,
			// Text hierarchy (all >= 4.5:1 on base, L1, and L2)
			"--dsw-alias-label-primary": PALETTE.fg,
			"--dsw-alias-label-primary-dimmed": PALETTE.labelPrimaryDimmed,
			"--dsw-alias-label-primary-bluish": PALETTE.fg,
			"--dsw-alias-label-secondary": PALETTE.labelSecondary,
			"--dsw-alias-label-tertiary": PALETTE.labelTertiary,
			"--dsw-alias-label-caption": PALETTE.labelTertiary,
			"--dsw-alias-label-dimmed": PALETTE.labelDimmed,
			"--dsw-alias-label-on-color": PALETTE.bgDeep,
			"--dsw-alias-label-primary-foreground": PALETTE.bgDeep,
			"--dsw-alias-label-primary-inverted": PALETTE.bg,
			// Brand, links, focus ring, interactive fills & semantic states
			"--dsw-alias-brand-primary": PALETTE.purple,
			"--dsw-alias-brand-primary-invert": PALETTE.bgDeep,
			"--dsw-alias-brand-primary-new-colorprimary-new-color": PALETTE.purple,
			"--dsw-alias-brand-text": PALETTE.purple,
			"--dsw-alias-link": PALETTE.purple,
			"--dsw-alias-button-primary-hover": PALETTE.purpleHover,
			"--dsw-alias-button-floating-hover": PALETTE.bgL2,
			"--dsw-alias-interactive-bg-hover": "rgba(189, 147, 249, 0.10)",
			"--dsw-alias-interactive-bg-active": "rgba(189, 147, 249, 0.18)",
			"--dsw-alias-interactive-bg-hover-accent": "rgba(189, 147, 249, 0.26)",
			"--dsw-alias-interactive-bg-hover-danger": "rgba(255, 119, 119, 0.18)",
			"--dsw-alias-interactive-bg-hover-solid": PALETTE.bgL2,
			"--dsw-alias-turn-trigger-bg": "rgba(189, 147, 249, 0.10)",
			"--dsw-alias-turn-trigger-bg-hover": "rgba(189, 147, 249, 0.18)",
			"--dsw-alias-state-success-primary": PALETTE.green,
			"--dsw-alias-state-warn-primary": PALETTE.orange,
			"--dsw-alias-state-warn-label": PALETTE.orange,
			"--dsw-alias-state-error-primary": PALETTE.red,
			"--dsw-alias-state-done-primary": PALETTE.purple,
			"--dsw-alias-hovercard-state-done": PALETTE.purple,
			"--dsw-alias-chart-tools": PALETTE.purple,
			"--dsw-alias-state-business-primary": PALETTE.purple,
			"--dsw-alias-state-idle-primary": PALETTE.commentBright,
			"--dsw-alias-switch-thumb": PALETTE.fg,
			// Markdown, diffs & JSON tree
			"--dsw-alias-markdown-code-block": PALETTE.bgDeep,
			"--dsw-alias-markdown-code-block-banner": PALETTE.bgL2,
			"--dsw-alias-markdown-code-segment-unselected": PALETTE.bgDeep,
			"--dsw-alias-markdown-code-segment-selected": PALETTE.selection,
			"--dsw-alias-markdown-citation": PALETTE.selection,
			"--dsw-alias-code-diff-added": "rgba(80, 250, 123, 0.14)",
			"--dsw-alias-code-diff-deleted": "rgba(255, 119, 119, 0.16)",
			"--dsw-alias-file-diff-added-bg": PALETTE.diffAddedBg,
			"--dsw-alias-file-diff-added-gutter": PALETTE.diffAddedGutter,
			"--dsw-alias-file-diff-added-marker": PALETTE.green,
			"--dsw-alias-file-diff-deleted-bg": PALETTE.diffDeletedBg,
			"--dsw-alias-file-diff-deleted-gutter": PALETTE.diffDeletedGutter,
			"--dsw-alias-file-diff-deleted-marker": PALETTE.red,
			"--dsw-alias-json-tree-hover": "rgba(189, 147, 249, 0.10)",
			"--dsw-alias-json-tree-icon": PALETTE.labelTertiary,
			"--dsw-alias-json-tree-keyword": PALETTE.pink,
			"--dsw-alias-json-tree-number": PALETTE.purple,
			"--dsw-alias-json-tree-property": PALETTE.cyan,
			"--dsw-alias-json-tree-punctuation": PALETTE.fg,
			"--dsw-alias-json-tree-string": PALETTE.yellow,
			// Think fade gradients & onboarding
			"--dsw-linear-gradient-think": "linear-gradient(180deg, #282a36 20.19%, rgba(40, 42, 54, 0) 100%)",
			"--dsw-linear-think-select": "linear-gradient(180deg, #343746 20.19%, rgba(52, 55, 70, 0) 100%)",
			"--dsw-alias-onboarding-accent": PALETTE.purple,
			"--dsw-alias-onboarding-card-fill": "rgba(52, 55, 70, 0.86)",
			"--dsw-alias-onboarding-secondary-fill": PALETTE.bgL3,
			"--dsw-alias-onboarding-checkbox-border": "rgba(98, 114, 164, 0.42)",
			"--dsw-gradient-onboarding-violet-stops": "#6272a4 33.102%, #bd93f9 50.954%, #ff79c6 85.326%, #6272a4",
			"--dsw-gradient-onboarding-blue-stops": "#6272a4 18.75%, #bd93f9 51.78%, #8be9fd 86.252%, #6272a4",
			"--dsw-gradient-onboarding-cyan-stops": "#6272a4 21.154%, #8be9fd 50.954%, #50fa7b 85.326%, #6272a4",
			// macOS vibrancy sidebar surfaces
			"--dsw-specific-sidebar-glass-fill": "rgba(68, 71, 90, 0.42)",
			"--dsw-specific-sidebar-glass-hover": "rgba(98, 114, 164, 0.45)",
			"--dsw-specific-sidebar-glass-collapsed-fill": "rgba(68, 71, 90, 0.42)",
			"--dsw-specific-sidebar-glass-collapsed-hover": "rgba(98, 114, 164, 0.45)",
			"--dsw-specific-sidebar-tint": "rgba(33, 34, 44, 0.56)",
			"--dsw-specific-sidebar-wash-top": "rgba(189, 147, 249, 0.09)",
			"--dsw-specific-sidebar-wash-bottom": "rgba(139, 233, 253, 0.07)",
		};

		/** Monotonic static ramps feeding indirect alias consumers (toast, tooltip, cards, badges). */
		const RAMP_TOKENS = {
			"--dsw-static-neutral-bluish-1000": PALETTE.ink,
			"--dsw-static-neutral-bluish-950": PALETTE.bg,
			"--dsw-static-neutral-bluish-900": PALETTE.bgDeep,
			"--dsw-static-neutral-bluish-875": PALETTE.bgL1,
			"--dsw-static-neutral-bluish-850": PALETTE.bgL2,
			"--dsw-static-neutral-bluish-800": PALETTE.bgL3,
			"--dsw-static-neutral-bluish-750": PALETTE.bgElevated,
			"--dsw-static-neutral-bluish-700": PALETTE.selection,
			"--dsw-static-neutral-bluish-600": PALETTE.comment,
			"--dsw-static-neutral-bluish-500": PALETTE.commentBright,
			"--dsw-static-neutral-bluish-400": PALETTE.labelTertiary,
			"--dsw-static-neutral-bluish-300": PALETTE.labelSecondary,
			"--dsw-static-neutral-bluish-200": PALETTE.labelSubtle,
			"--dsw-static-neutral-bluish-150": PALETTE.labelPrimaryDimmed,
			"--dsw-static-neutral-bluish-100": PALETTE.labelNearWhite,
			"--dsw-static-neutral-bluish-50": PALETTE.fg,
			"--dsw-static-neutral-bluish-00": PALETTE.fg,
			"--dsw-static-neutral-1000": PALETTE.ink,
			"--dsw-static-neutral-850": PALETTE.bgL1,
			"--dsw-static-neutral-800": PALETTE.bgL2,
			"--dsw-static-neutral-700": PALETTE.bgL3,
			"--dsw-static-neutral-600": PALETTE.selection,
			"--dsw-static-neutral-550": PALETTE.comment,
			"--dsw-static-neutral-00": PALETTE.fg,
			"--dsw-static-green-900": PALETTE.diffAddedBg,
			"--dsw-static-green-500": PALETTE.green,
			"--dsw-static-green-400": PALETTE.green,
			"--dsw-static-green-500-a12": "rgba(80, 250, 123, 0.14)",
			"--dsw-static-amber-900": PALETTE.warnBg,
			"--dsw-static-amber-600": PALETTE.orange,
			"--dsw-static-amber-500": PALETTE.orange,
			"--dsw-static-amber-400": PALETTE.yellow,
			"--dsw-static-red-400": PALETTE.red,
			"--dsw-static-red-500": PALETTE.red,
			"--dsw-static-red-400-a12": "rgba(255, 119, 119, 0.16)",
			"--dsw-static-violet-400": PALETTE.purple,
			"--dsw-static-blue-300": PALETTE.cyan,
			"--dsw-static-blue-400": PALETTE.purple,
			"--dsw-static-blue-450": PALETTE.cyan,
			"--dsw-static-blue-500": PALETTE.purple,
			"--dsw-static-deepseek-800": PALETTE.businessBg,
			"--dsw-static-deepseek-400": PALETTE.purple,
			"--dsw-static-deepseek-450": PALETTE.purple,
			"--dsw-static-deepseek-500": PALETTE.pink,
		};

		/** Official Dracula syntax highlighting for shiki css-variables code blocks. */
		const SHIKI_TOKENS = {
			"--shiki-foreground": PALETTE.fg,
			"--shiki-background": PALETTE.bgDeep,
			"--shiki-token-constant": PALETTE.purple,
			"--shiki-token-string": PALETTE.yellow,
			"--shiki-token-string-expression": PALETTE.yellow,
			"--shiki-token-comment": PALETTE.commentBright,
			"--shiki-token-keyword": PALETTE.pink,
			"--shiki-token-parameter": PALETTE.orange,
			"--shiki-token-function": PALETTE.green,
			"--shiki-token-punctuation": PALETTE.fg,
			"--shiki-token-link": PALETTE.cyan,
		};

		/** Complete dark-mode token table. */
		const TOKENS = Object.freeze(Object.assign({}, ALIAS_TOKENS, RAMP_TOKENS, SHIKI_TOKENS));

		/** Mode-paired override layer: empty `light` strips inline overrides cleanly on light switch. */
		const OVERRIDES = Object.freeze(Object.fromEntries(
			Object.entries(TOKENS).map(([name, value]) => [name, Object.freeze({ light: "", dark: value })]),
		));

		/** Browser surfaces outside CSS variables, strictly scoped to dark mode. */
		const SURFACE_STYLE = [
			"body[data-ds-dark-theme]::selection, body[data-ds-dark-theme] ::selection {",
			"  background: rgba(189, 147, 249, 0.34);",
			"  color: #f8f8f2;",
			"}",
			"body[data-ds-dark-theme] {",
			"  caret-color: #ff79c6;",
			"}",
			"body[data-ds-dark-theme] a {",
			"  text-underline-offset: 0.18em;",
			"}",
		].join("\n");

		function installSurfaceStyle() {
			if (typeof document === "undefined" || !document.head) return () => {};
			if (typeof document.head.querySelectorAll === "function") {
				for (const stale of document.head.querySelectorAll(`style[${SURFACE_STYLE_ATTR}]`)) stale.remove();
			}
			const style = document.createElement("style");
			style.setAttribute(SURFACE_STYLE_ATTR, "");
			style.textContent = SURFACE_STYLE;
			document.head.append(style);
			return () => { style.remove(); };
		}

		const inject = ["theme"];

		function apply(ctx) {
			const theme = ctx.theme;
			if (typeof theme?.overrideTokens === "function") {
				ctx.effect(
					() => theme.overrideTokens(SOURCE_ID, OVERRIDES),
					"dsh-dracula-theme: override dark tokens",
				);
			} else if (typeof theme?.register === "function") {
				// Legacy fallback for older hosts without overrideTokens; selects once without hijacking manual switches.
				ctx.effect(() => {
					let disposed = false;
					const unregister = theme.register({ id: THEME_ID, colorScheme: "dark", tokens: TOKENS });
					if (typeof theme.getTheme === "function" && typeof theme.setTheme === "function") {
						queueMicrotask(() => {
							if (disposed) return;
							const snap = theme.getTheme();
							if (snap?.preference !== THEME_ID && snap?.preference !== "light" && snap?.active?.colorScheme !== "light") {
								theme.setTheme(THEME_ID);
							}
						});
					}
					return () => {
						disposed = true;
						if (typeof unregister === "function") unregister();
					};
				}, "dsh-dracula-theme: register dracula theme");
			}
			ctx.effect(installSurfaceStyle, "dsh-dracula-theme: inject dark surfaces");
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		exports.TOKENS = TOKENS;
		exports.OVERRIDES = OVERRIDES;
		exports.PALETTE = PALETTE;
		exports.SURFACE_STYLE = SURFACE_STYLE;
		return module.exports;
	}
});
