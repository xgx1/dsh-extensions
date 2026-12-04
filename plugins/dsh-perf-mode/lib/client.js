window.__ModuleLoader__.load({
	id: "dsh-perf-mode",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		//#region src/client/index.js
		const STYLE_ATTR = "data-dsh-perf-mode";

		/**
		 * Global stylesheet disabling animations, transitions, smooth scrolling,
		 * and backdrop blur, while rebinding translucent menu/toolbar surfaces to
		 * opaque semantic theme tokens so light, dark, and custom themes stay harmonized.
		 */
		const STYLE = [
			"/* dsh-perf-mode: animation, transition, and smooth scrolling off */",
			"*, *::before, *::after {",
			"  animation: none !important;",
			"  transition: none !important;",
			"  scroll-behavior: auto !important;",
			"}",
			"/* dsh-perf-mode: backdrop blur off (html body beats body in gradient-shadow-text.css) */",
			"html body {",
			"  --dsw-menu-backdrop-filter: none;",
			"}",
			"*, *::before, *::after {",
			"  backdrop-filter: none !important;",
			"  -webkit-backdrop-filter: none !important;",
			"}",
			"/* dsh-perf-mode: opaque theme-token surfaces when backdrop blur is off */",
			"html body,",
			"html body[data-ds-dark-theme] {",
			"  --dsw-menu-surface-fill: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2));",
			"  --dsw-alias-menu-group-header-fill: var(--dsw-alias-bg-layer-2);",
			"  --dsw-alias-button-tool-bar-fill: var(--dsw-alias-bg-layer-2);",
			"  --dsw-alias-button-tool-bar-fill-invisible: var(--dsw-alias-bg-layer-1);",
			"  --dsw-alias-button-tool-bar-hover: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2));",
			"}",
		].join("\n");

		function wrapMethod(target, method, makeWrapper) {
			if (!target || typeof target[method] !== "function") return null;
			const hadOwn = Object.prototype.hasOwnProperty.call(target, method);
			const native = target[method];
			const wrapper = makeWrapper(native);
			target[method] = wrapper;
			return () => {
				if (target[method] !== wrapper) return;
				if (hadOwn) target[method] = native;
				else delete target[method];
			};
		}

		function wrapScroll(target, method) {
			return wrapMethod(target, method, (native) => function (arg) {
				if (arguments.length === 0) return native.call(this);
				// Preserve WebIDL 1-arg dictionary vs 2-arg (x, y) overload resolution.
				if (arguments.length === 1) {
					const instant = arg !== null && typeof arg === "object" && "behavior" in arg
						? { ...arg, behavior: "auto" }
						: arg;
					return native.call(this, instant);
				}
				return native.apply(this, arguments);
			});
		}

		function installScriptOverrides() {
			const restorers = [];
			const add = (r) => { if (r) restorers.push(r); };

			if (typeof Element !== "undefined" && Element.prototype) {
				add(wrapMethod(Element.prototype, "animate", (native) => function (keyframes, options) {
					const zeroed = typeof options !== "object" || options === null
						? { duration: 0 }
						: { ...options, duration: 0, delay: 0, endDelay: 0 };
					return native.call(this, keyframes, zeroed);
				}));
				for (const method of ["scrollIntoView", "scroll", "scrollTo", "scrollBy"]) {
					add(wrapScroll(Element.prototype, method));
				}
			}
			if (typeof window !== "undefined") {
				for (const method of ["scroll", "scrollTo", "scrollBy"]) {
					add(wrapScroll(window, method));
				}
			}
			return () => {
				for (let i = restorers.length - 1; i >= 0; i--) restorers[i]();
			};
		}

		function installStyle() {
			if (typeof document === "undefined" || !document.head) return () => {};
			if (typeof document.head.querySelectorAll === "function") {
				for (const stale of document.head.querySelectorAll(`style[${STYLE_ATTR}]`)) stale.remove();
			}
			const style = document.createElement("style");
			style.setAttribute(STYLE_ATTR, "");
			style.textContent = STYLE;
			document.head.append(style);
			return () => { style.remove(); };
		}

		function apply(ctx) {
			ctx.effect(() => {
				const removeStyle = installStyle();
				const restoreScripts = installScriptOverrides();
				return () => {
					removeStyle();
					restoreScripts();
				};
			}, "dsh-perf-mode: disable animations and blur");
		}
		//#endregion
		exports.apply = apply;
		exports.STYLE = STYLE;
		return module.exports;
	}
});
