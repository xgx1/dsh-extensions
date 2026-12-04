/**
 * Official Dracula dark-mode runtime boundary for the DSH Web GUI.
 *
 * All palette colors, 167 verified tokens, overrides, and surface CSS live in
 * `rust/` (`dsh-dracula-theme-core`). `nub run build` verifies WCAG + ramp
 * monotonicity in Rust, emits `lib/tokens.generated.js` (ESM) and wraps this
 * runtime into `lib/client.js` as a classic `<script>` bundle for DSH combo loading.
 */
function createDraculaClient({ PALETTE, TOKENS, OVERRIDES, SURFACE_STYLE }) {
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

	return { apply, inject, TOKENS, OVERRIDES, PALETTE, SURFACE_STYLE };
}
