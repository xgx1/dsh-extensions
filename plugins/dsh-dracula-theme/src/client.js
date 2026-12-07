/**
 * Material Design 3 (Fidelity, seed #bd93f9) dual-theme runtime boundary for the DSH Web GUI.
 *
 * All M3 color roles, dual-mode DSH/Shiki tokens, WCAG 2.1 verification, and CSS live in
 * `rust/` (`dsh-dracula-theme-core`). `nub run build` verifies contrast + monotonicity in
 * Rust, emits `lib/tokens.generated.js` (ESM), and wraps this boundary into `lib/client.js`
 * as a classic `<script>` bundle for DSH combo loading.
 */
function createDraculaClient({ M3_ROLES, CONTROL_SCALE, DARK_TOKENS, LIGHT_TOKENS, OVERRIDES, SURFACE_STYLE }) {
	const SOURCE_ID = "dsh-dracula-theme";
	const THEME_ID = "dracula";
	const SURFACE_STYLE_ATTR = "data-dsh-dracula-surfaces";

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
				"dsh-dracula-theme: override dual-mode M3 tokens",
			);
		} else if (typeof theme?.register === "function") {
			// Legacy fallback for older hosts without overrideTokens; selects once without hijacking manual switches.
			ctx.effect(() => {
				let disposed = false;
				const unregister = theme.register({ id: THEME_ID, colorScheme: "dark", tokens: DARK_TOKENS });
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
			}, "dsh-dracula-theme: register legacy dark theme");
		}
		ctx.effect(installSurfaceStyle, "dsh-dracula-theme: inject M3 roles and surfaces");
	}

	return { apply, inject, M3_ROLES, CONTROL_SCALE, DARK_TOKENS, LIGHT_TOKENS, OVERRIDES, SURFACE_STYLE };
}
