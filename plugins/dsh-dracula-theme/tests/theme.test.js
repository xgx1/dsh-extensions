// dsh-dracula-theme verification suite: lifecycle, surface style, WCAG 2.1 contrast, and full DSH dark-token coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { apply as hostApply } from '../lib/index.js';
import * as generatedTokens from '../lib/tokens.generated.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");

let spec;
globalThis.window = { __ModuleLoader__: { load: (s) => { spec = s; } } };
await import('../lib/client.js');

const exported = spec.factory(() => { throw new Error("dsh-dracula-theme does not require runtime modules"); });
const { TOKENS, OVERRIDES, PALETTE, SURFACE_STYLE } = exported;

function createFakeDocument() {
  const nodes = [];
  const head = {
    children: nodes,
    append(node) { nodes.push(node); },
    querySelectorAll(selector) {
      const m = selector.match(/^style\[([^\]]+)\]$/);
      if (!m) return [];
      return nodes.filter((n) => n.tagName === "STYLE" && m[1] in n.attrs);
    },
  };
  return {
    head,
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        attrs: {},
        textContent: "",
        setAttribute(k, v) { el.attrs[k] = String(v); },
        remove() {
          const idx = nodes.indexOf(el);
          if (idx >= 0) nodes.splice(idx, 1);
        },
      };
      return el;
    },
  };
}

function createCtx(theme) {
  const effects = [];
  const events = [];
  const ctx = {
    theme,
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
    on(event, listener) {
      events.push({ event, listener });
      return () => {};
    },
  };
  return {
    ctx,
    effects,
    events,
    disposeAll() {
      for (const e of [...effects].reverse()) {
        if (typeof e.dispose === "function") e.dispose();
      }
    },
  };
}

function withDocument(doc, fn) {
  const prev = globalThis.document;
  if (doc === undefined) delete globalThis.document;
  else globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

// --- WCAG 2.1 luminance & contrast helpers ---
function parseColor(str) {
  const hex = str.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgba = str.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgba) {
    return { r: +rgba[1], g: +rgba[2], b: +rgba[3], a: rgba[4] === undefined ? 1 : +rgba[4] };
  }
  throw new Error(`Unsupported color format: ${str}`);
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function srgbChannel(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color) {
  const c = typeof color === "string" ? parseColor(color) : color;
  return 0.2126 * srgbChannel(c.r) + 0.7152 * srgbChannel(c.g) + 0.0722 * srgbChannel(c.b);
}

function contrastRatio(fgStr, bgStr) {
  const bg = parseColor(bgStr);
  let fg = parseColor(fgStr);
  if (fg.a < 1) fg = compositeOver(fg, bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function resolveStylesDir() {
  const candidates = [];
  if (process.env.DSH_CLIENT_ROOT) {
    const root = resolve(process.env.DSH_CLIENT_ROOT);
    candidates.push(
      root,
      join(root, "ui-theme/src/styles"),
      join(root, "packages/client/ui-theme/src/styles"),
    );
  }
  candidates.push(
    resolve(PKG_ROOT, "../../../deepseek-harness-dev/packages/client/ui-theme/src/styles"),
    resolve(PKG_ROOT, "../../../deepseek-harness/packages/client/ui-theme/src/styles"),
  );
  return candidates.find((dir) => existsSync(join(dir, "design-platform.css"))) ?? null;
}

function parseCssBlocks(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = [];
  for (const m of clean.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, " ");
    const props = [];
    for (const p of m[2].matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
      props.push({ name: p[1], value: p[2].trim() });
    }
    blocks.push({ selector, props });
  }
  return blocks;
}

test("host entry and client module metadata are intact", () => {
  assert.equal(typeof hostApply, "function");
  assert.equal(hostApply(), undefined);
  assert.equal(spec.id, "dsh-dracula-theme");
  assert.deepEqual(exported.inject, ["theme"]);
  assert.equal(typeof exported.apply, "function");
  assert.equal(Object.keys(TOKENS).length, 167);
  // DSH client-modules concatenates lib/client.js into classic <script> combo bundles (no ESM import/export).
  const clientSource = readFileSync(join(PKG_ROOT, "lib/client.js"), "utf8");
  assert.doesNotThrow(
    () => new vm.Script(clientSource, { filename: "lib/client.js" }),
    "lib/client.js must parse as a classic <script> with zero top-level ESM syntax",
  );
  assert.deepEqual(PALETTE, generatedTokens.PALETTE);
  assert.deepEqual(TOKENS, generatedTokens.TOKENS);
  assert.deepEqual(OVERRIDES, generatedTokens.OVERRIDES);
  assert.equal(SURFACE_STYLE, generatedTokens.SURFACE_STYLE);
});

test("overrideTokens path registers mode-paired overrides, injects dark surface style, supports HMR and clean dispose", () => {
  const doc = createFakeDocument();
  const layers = new Map();
  let disposeCount = 0;
  const theme = {
    overrideTokens(source, tokens) {
      const entry = { tokens };
      layers.set(source, entry);
      return () => {
        disposeCount += 1;
        if (layers.get(source) === entry) layers.delete(source);
      };
    },
    register() { throw new Error("should not call legacy register when overrideTokens exists"); },
  };

  withDocument(doc, () => {
    const first = createCtx(theme);
    exported.apply(first.ctx);
    assert.equal(first.events.length, 0, "must not attach theme/change hijack listener");
    assert.ok(layers.has("dsh-dracula-theme"));
    assert.equal(layers.get("dsh-dracula-theme").tokens, OVERRIDES);
    assert.equal(doc.head.children.length, 1);
    assert.ok("data-dsh-dracula-surfaces" in doc.head.children[0].attrs);
    assert.equal(doc.head.children[0].textContent, SURFACE_STYLE);

    // Simulate HMR re-apply before old dispose: deduplicates stale surface style and replaces layer
    const second = createCtx(theme);
    exported.apply(second.ctx);
    assert.equal(doc.head.children.length, 1, "HMR re-apply must deduplicate surface <style>");

    // Old disposer must not tear down the newer override layer
    first.disposeAll();
    assert.ok(layers.has("dsh-dracula-theme"));
    assert.equal(doc.head.children.length, 1);

    // Disposing active scope cleans up both override layer and surface <style>
    second.disposeAll();
    assert.equal(layers.size, 0);
    assert.equal(doc.head.children.length, 0);
    assert.equal(disposeCount, 2);
  });
});

test("OVERRIDES maps every token to { light: '', dark: value } for zero light-mode leak", () => {
  assert.deepEqual(Object.keys(OVERRIDES), Object.keys(TOKENS));
  for (const [name, modes] of Object.entries(OVERRIDES)) {
    assert.equal(modes.light, "", `${name} must use empty string in light mode`);
    assert.equal(modes.dark, TOKENS[name]);
  }
});

test("SURFACE_STYLE is strictly scoped to body[data-ds-dark-theme] and works in documentless mode", () => {
  const rules = [...SURFACE_STYLE.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  assert.ok(rules.length >= 3);
  for (const [, rawSelector] of rules) {
    for (const part of rawSelector.split(",").map((s) => s.trim())) {
      assert.ok(part.startsWith("body[data-ds-dark-theme]"), `Unscoped selector: ${part}`);
    }
  }
  assert.match(SURFACE_STYLE, /::selection/);
  assert.match(SURFACE_STYLE, /rgba\(189, 147, 249, 0\.34\)/);
  assert.match(SURFACE_STYLE, /caret-color:\s*#ff79c6/);
  assert.match(SURFACE_STYLE, /text-underline-offset:\s*0\.18em/);

  withDocument(undefined, () => {
    const { ctx, disposeAll } = createCtx({ overrideTokens: () => () => {} });
    assert.doesNotThrow(() => exported.apply(ctx));
    assert.doesNotThrow(() => disposeAll());
  });
});

test("legacy register fallback selects once on dark/system without hijacking manual Light/Dark switches", async () => {
  const selected = [];
  let preference = "system";
  let registered = null;
  let unregistered = false;
  const theme = {
    register(def) {
      registered = def;
      return () => { unregistered = true; };
    },
    getTheme() { return { preference, active: { colorScheme: preference === "light" ? "light" : "dark" } }; },
    setTheme(id) { selected.push(id); preference = id; },
  };

  await withDocument(createFakeDocument(), async () => {
    const run = createCtx(theme);
    exported.apply(run.ctx);
    assert.equal(registered.id, "dracula");
    assert.equal(registered.colorScheme, "dark");
    assert.equal(registered.tokens, TOKENS);
    assert.equal(run.events.length, 0, "legacy fallback must NOT attach theme/change hijack loop");
    assert.deepEqual(selected, []);
    await Promise.resolve();
    assert.deepEqual(selected, ["dracula"]);

    // User manually switches to Light: fallback must stay out of the way
    preference = "light";
    await Promise.resolve();
    assert.equal(preference, "light");
    assert.deepEqual(selected, ["dracula"]);

    run.disposeAll();
    assert.equal(unregistered, true);
  });
});

test("legacy register fallback guards queued microtask on early dispose and respects light preference", async () => {
  const selected = [];
  const theme = {
    register() { return () => {}; },
    getTheme() { return { preference: "dark", active: { colorScheme: "dark" } }; },
    setTheme(id) { selected.push(id); },
  };
  await withDocument(undefined, async () => {
    const early = createCtx(theme);
    exported.apply(early.ctx);
    early.disposeAll();
    await Promise.resolve();
    assert.deepEqual(selected, [], "disposed guard must cancel queued setTheme");

    const lightTheme = {
      register() { return () => {}; },
      getTheme() { return { preference: "light", active: { colorScheme: "light" } }; },
      setTheme(id) { selected.push(id); },
    };
    const lightRun = createCtx(lightTheme);
    exported.apply(lightRun.ctx);
    await Promise.resolve();
    assert.deepEqual(selected, [], "must not force dracula when user is in light mode");
    lightRun.disposeAll();
  });
});

test("surface elevation, neutral-bluish ramp, and neutral card tokens are strictly monotonic", () => {
  for (const [name, value] of Object.entries(TOKENS)) {
    assert.match(name, /^--[a-z0-9-]+$/, `Invalid CSS custom property name: ${name}`);
    assert.ok(typeof value === "string" && value.trim().length > 0, `Empty value for ${name}`);
  }
  assert.notEqual(TOKENS["--dsw-static-neutral-bluish-750"], "#6272a4", "750 surface must never be comment blue");
  assert.notEqual(TOKENS["--dsw-static-neutral-850"], TOKENS["--dsw-static-neutral-800"], "card-fill must differ from card-fill-hover");

  const surfaceLadder = [
    "--dsw-static-neutral-bluish-1000",
    "--dsw-specific-sidebar-fill",
    "--dsw-alias-bg-base",
    "--dsw-alias-bg-layer-1",
    "--dsw-alias-bg-layer-2",
    "--dsw-static-neutral-bluish-750",
    "--dsw-alias-bg-layer-3",
    "--dsw-alias-bg-multi-select",
  ];
  for (let i = 1; i < surfaceLadder.length; i++) {
    const prev = surfaceLadder[i - 1];
    const curr = surfaceLadder[i];
    assert.ok(
      relativeLuminance(TOKENS[prev]) < relativeLuminance(TOKENS[curr]),
      `Non-monotonic elevation: ${prev} (${TOKENS[prev]}) >= ${curr} (${TOKENS[curr]})`,
    );
  }

  const bluishRamp = [
    "1000", "900", "950", "875", "850", "750", "800", "700",
    "600", "500", "400", "300", "200", "150", "100", "50",
  ];
  for (let i = 1; i < bluishRamp.length; i++) {
    const prev = TOKENS[`--dsw-static-neutral-bluish-${bluishRamp[i - 1]}`];
    const curr = TOKENS[`--dsw-static-neutral-bluish-${bluishRamp[i]}`];
    assert.ok(
      relativeLuminance(prev) < relativeLuminance(curr),
      `Non-monotonic bluish ramp: ${bluishRamp[i - 1]} (${prev}) >= ${bluishRamp[i]} (${curr})`,
    );
  }
});

test("WCAG 2.1 AA contrast ratios pass for all text (>= 4.5:1) and UI (>= 3.0:1) pairs", () => {
  const deep = TOKENS["--dsw-specific-sidebar-fill"];
  const base = TOKENS["--dsw-alias-bg-base"];
  const l1 = TOKENS["--dsw-alias-bg-layer-1"];
  const l2 = TOKENS["--dsw-alias-bg-layer-2"];
  const toast = TOKENS["--dsw-static-neutral-bluish-750"];
  const sel = TOKENS["--dsw-alias-bg-multi-select"];

  const textPairs = [
    // Primary, secondary, tertiary, caption, dimmed text across base / L1 / L2
    ["label-primary on base", TOKENS["--dsw-alias-label-primary"], base],
    ["label-primary on L2", TOKENS["--dsw-alias-label-primary"], l2],
    ["label-primary-dimmed on L2", TOKENS["--dsw-alias-label-primary-dimmed"], l2],
    ["label-secondary on L2", TOKENS["--dsw-alias-label-secondary"], l2],
    ["label-tertiary on base", TOKENS["--dsw-alias-label-tertiary"], base],
    ["label-tertiary on L1", TOKENS["--dsw-alias-label-tertiary"], l1],
    ["label-tertiary on L2", TOKENS["--dsw-alias-label-tertiary"], l2],
    ["label-caption on L2", TOKENS["--dsw-alias-label-caption"], l2],
    ["label-dimmed on base", TOKENS["--dsw-alias-label-dimmed"], base],
    ["label-dimmed on L1", TOKENS["--dsw-alias-label-dimmed"], l1],
    ["label-dimmed on L2", TOKENS["--dsw-alias-label-dimmed"], l2],
    // Saturated buttons, send button, error button, inverted badges
    ["label-on-color on brand-primary", TOKENS["--dsw-alias-label-on-color"], TOKENS["--dsw-alias-brand-primary"]],
    ["label-on-color on send-hover (deepseek-500)", TOKENS["--dsw-alias-label-on-color"], TOKENS["--dsw-static-deepseek-500"]],
    ["label-on-color on error-primary", TOKENS["--dsw-alias-label-on-color"], TOKENS["--dsw-alias-state-error-primary"]],
    ["label-primary-foreground on brand-primary", TOKENS["--dsw-alias-label-primary-foreground"], TOKENS["--dsw-alias-brand-primary"]],
    ["label-primary-foreground on button-primary-hover", TOKENS["--dsw-alias-label-primary-foreground"], TOKENS["--dsw-alias-button-primary-hover"]],
    ["label-primary-inverted on contrast-fill (bluish-50)", TOKENS["--dsw-alias-label-primary-inverted"], TOKENS["--dsw-static-neutral-bluish-50"]],
    // Links, brand text, semantic states on base / L1 / L2 / badges
    ["link on base", TOKENS["--dsw-alias-link"], base],
    ["link on L2", TOKENS["--dsw-alias-link"], l2],
    ["success on L2", TOKENS["--dsw-alias-state-success-primary"], l2],
    ["success on success-tertiary", TOKENS["--dsw-alias-state-success-primary"], TOKENS["--dsw-static-green-900"]],
    ["warn on L2", TOKENS["--dsw-alias-state-warn-primary"], l2],
    ["warn-label on warn-tertiary", TOKENS["--dsw-alias-state-warn-label"], TOKENS["--dsw-static-amber-900"]],
    ["error on base", TOKENS["--dsw-alias-state-error-primary"], base],
    ["error on L1", TOKENS["--dsw-alias-state-error-primary"], l1],
    ["error on L2", TOKENS["--dsw-alias-state-error-primary"], l2],
    ["done on L2", TOKENS["--dsw-alias-state-done-primary"], l2],
    ["business on business-tertiary", TOKENS["--dsw-alias-state-business-primary"], TOKENS["--dsw-static-deepseek-800"]],
    // Toast, tooltip, sidebar, hovercard
    ["toast-label on toast-bg", TOKENS["--dsw-static-neutral-bluish-00"], toast],
    ["toast-action on toast-bg", TOKENS["--dsw-static-deepseek-400"], toast],
    ["sidebar primary ink on sidebar-fill", TOKENS["--dsw-alias-label-primary"], deep],
    ["sidebar active ink on active-accent", TOKENS["--dsw-alias-label-primary"], sel],
    ["hovercard secondary on hovercard-bg", TOKENS["--dsw-static-neutral-bluish-300"], l2],
    ["hovercard tertiary on hovercard-bg", TOKENS["--dsw-static-neutral-bluish-400"], l2],
    // Shiki syntax tokens on code block background
    ["shiki foreground", TOKENS["--shiki-foreground"], TOKENS["--shiki-background"]],
    ["shiki string", TOKENS["--shiki-token-string"], TOKENS["--shiki-background"]],
    ["shiki function", TOKENS["--shiki-token-function"], TOKENS["--shiki-background"]],
    ["shiki constant", TOKENS["--shiki-token-constant"], TOKENS["--shiki-background"]],
    ["shiki keyword", TOKENS["--shiki-token-keyword"], TOKENS["--shiki-background"]],
    ["shiki parameter", TOKENS["--shiki-token-parameter"], TOKENS["--shiki-background"]],
    ["shiki link", TOKENS["--shiki-token-link"], TOKENS["--shiki-background"]],
    ["shiki comment", TOKENS["--shiki-token-comment"], TOKENS["--shiki-background"]],
    // File diff & JSON tree
    ["diff added marker on added-bg", TOKENS["--dsw-alias-file-diff-added-marker"], TOKENS["--dsw-alias-file-diff-added-bg"]],
    ["diff deleted marker on deleted-bg", TOKENS["--dsw-alias-file-diff-deleted-marker"], TOKENS["--dsw-alias-file-diff-deleted-bg"]],
    ["json-tree keyword on L2", TOKENS["--dsw-alias-json-tree-keyword"], l2],
    ["json-tree property on L2", TOKENS["--dsw-alias-json-tree-property"], l2],
    ["json-tree string on L2", TOKENS["--dsw-alias-json-tree-string"], l2],
    // Selection surface
    ["selection text on composited base", "#f8f8f2", (() => {
      const c = compositeOver(parseColor("rgba(189, 147, 249, 0.34)"), parseColor(base));
      return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
    })()],
  ];

  for (const [label, fg, bg] of textPairs) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `WCAG AA text contrast failed (${ratio.toFixed(2)}:1 < 4.5:1) for ${label} (${fg} on ${bg})`);
  }

  const uiPairs = [
    ["scrollbar-bg-l1 on base", TOKENS["--dsw-alias-scrollbar-bg-l1"], base],
    ["scrollbar-hover-l1 on base", TOKENS["--dsw-alias-scrollbar-hover-l1"], base],
    ["scrollbar-bg-l2 on L2", TOKENS["--dsw-alias-scrollbar-bg-l2"], l2],
    ["scrollbar-hover-l2 on L2", TOKENS["--dsw-alias-scrollbar-hover-l2"], l2],
    ["focus-ring on base", TOKENS["--dsw-alias-state-business-primary"], base],
    ["focus-ring on L2", TOKENS["--dsw-alias-state-business-primary"], l2],
    ["state-idle on L2", TOKENS["--dsw-alias-state-idle-primary"], l2],
    ["border-l4 on L2", TOKENS["--dsw-alias-border-l4"], l2],
    ["switch-thumb on off track (border-l3 over L2)", TOKENS["--dsw-alias-switch-thumb"], (() => {
      const c = compositeOver(parseColor(TOKENS["--dsw-alias-border-l3"]), parseColor(l2));
      return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
    })()],
  ];

  for (const [label, fg, bg] of uiPairs) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 3.0, `WCAG AA UI contrast failed (${ratio.toFixed(2)}:1 < 3.0:1) for ${label} (${fg} on ${bg})`);
  }
});

const STYLES_DIR = resolveStylesDir();
test("covers 100% of body[data-ds-dark-theme] tokens across all DSH stylesheets with zero unknown names", {
  skip: !STYLES_DIR && "DSH ui-theme styles directory not found (set DSH_CLIENT_ROOT)",
}, () => {
  // 1. Every exported token name must actually exist in DSH ui-theme stylesheets
  const declaredInRepo = new Set();
  for (const file of readdirSync(STYLES_DIR).filter((f) => f.endsWith(".css"))) {
    for (const block of parseCssBlocks(readFileSync(join(STYLES_DIR, file), "utf8"))) {
      for (const prop of block.props) declaredInRepo.add(prop.name);
    }
  }
  const unknown = Object.keys(TOKENS).filter((name) => !declaredInRepo.has(name));
  assert.deepEqual(unknown, [], `Unknown tokens not declared in DSH ui-theme: ${unknown.join(", ")}`);

  // 2. Collect ALL body[data-ds-dark-theme] blocks across design-platform, shiki, onboarding, gradient-shadow-text
  const sheets = ["design-platform.css", "shiki.css", "onboarding.css", "gradient-shadow-text.css"];
  const darkAliases = new Map();
  const darkDecls = [];
  for (const sheet of sheets) {
    const blocks = parseCssBlocks(readFileSync(join(STYLES_DIR, sheet), "utf8"));
    const darkBlocks = blocks.filter((b) => b.selector.includes("body[data-ds-dark-theme]"));
    assert.ok(darkBlocks.length > 0, `No body[data-ds-dark-theme] block found in ${sheet}`);
    for (const block of darkBlocks) {
      for (const prop of block.props) {
        if (prop.name.startsWith("--dsw-static-")) continue;
        darkAliases.set(prop.name, prop.value);
        darkDecls.push({ sheet, selector: block.selector, ...prop });
      }
    }
  }

  const isCovered = (name, seen = new Set()) => {
    if (TOKENS[name]) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    const expr = darkAliases.get(name);
    if (!expr) return false;
    const refs = [...expr.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)].map((m) => m[1]);
    return refs.length > 0 && refs.every((ref) => isCovered(ref, seen));
  };

  const missing = [];
  for (const decl of darkDecls) {
    if (TOKENS[decl.name]) continue;
    const refs = [...decl.value.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)].map((m) => m[1]);
    if (refs.length > 0 && refs.every((ref) => isCovered(ref))) continue;
    missing.push(`${decl.sheet} (${decl.selector}): ${decl.name} -> ${decl.value}`);
  }
  assert.deepEqual(missing, [], `Uncovered dark-theme tokens:\n${missing.join("\n")}`);
});
