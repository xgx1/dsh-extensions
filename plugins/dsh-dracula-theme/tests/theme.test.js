// dsh-dracula-theme verification suite: lifecycle, M3 roles, dual-theme WCAG 2.1 contrast, and 100% DSH dark+light coverage.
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
const { M3_ROLES, CONTROL_SCALE, DARK_TOKENS, LIGHT_TOKENS, OVERRIDES, SURFACE_STYLE } = exported;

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
  try { return fn(); } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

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
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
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
    candidates.push(root, join(root, "ui-theme/src/styles"), join(root, "packages/client/ui-theme/src/styles"));
  }
  candidates.push(
    resolve(PKG_ROOT, "../../../deepseek-harness-dev/packages/client/ui-theme/src/styles"),
    resolve(PKG_ROOT, "../../../deepseek-harness/packages/client/ui-theme/src/styles"),
  );
  return candidates.find((d) => existsSync(join(d, "design-platform.css"))) || null;
}

function parseCssBlocks(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = [];
  const re = /([^{}]+)\{([^{}]+)\}/g;
  let match;
  while ((match = re.exec(clean)) !== null) {
    const selector = match[1].trim().replace(/\s+/g, " ");
    const props = [];
    for (const decl of match[2].split(";")) {
      const m = decl.trim().match(/^(--[a-zA-Z0-9-]+)\s*:\s*(.+)$/);
      if (m) props.push({ name: m[1], value: m[2].trim() });
    }
    blocks.push({ selector, props });
  }
  return blocks;
}

test("host module exports no-op apply and classic combo client bundle parses cleanly", () => {
  assert.equal(typeof hostApply, "function");
  assert.equal(hostApply({}), undefined);
  assert.equal(spec.id, "dsh-dracula-theme");
  assert.deepEqual(exported.inject, ["theme"]);
  assert.equal(typeof exported.apply, "function");

  const rawBundle = readFileSync(join(PKG_ROOT, "lib/client.js"), "utf8");
  assert.doesNotThrow(() => new vm.Script(rawBundle, { filename: "lib/client.js" }));
  for (const line of rawBundle.split("\n")) {
    const trimmed = line.trimStart();
    assert.ok(!trimmed.startsWith("import "), `classic bundle must not contain ESM import: ${line}`);
    assert.ok(!trimmed.startsWith("export "), `classic bundle must not contain ESM export: ${line}`);
  }

  assert.deepEqual(M3_ROLES, generatedTokens.M3_ROLES);
  assert.deepEqual(CONTROL_SCALE, generatedTokens.CONTROL_SCALE);
  assert.deepEqual(CONTROL_SCALE, { controlHeight: 40, controlHeightCompact: 32, radiusSm: 8, radiusMd: 12, radiusLg: 16, radiusPanel: 28 });
  for (const mode of [DARK_TOKENS, LIGHT_TOKENS]) {
    assert.equal(mode["--dsw-radius-xs"], "8px");
    assert.equal(mode["--dsw-radius-sm"], "8px");
    assert.equal(mode["--dsw-radius-md"], "12px");
    assert.equal(mode["--dsw-radius-lg"], "16px");
    assert.equal(mode["--dsw-radius-xl"], "16px");
    assert.equal(mode["--dsw-radius-panel"], "28px");
    assert.equal(mode["--ds-transition-duration"], "0ms");
    assert.equal(mode["--ds-transition-duration-fast"], "0ms");
    assert.equal(mode["--ds-transition-duration-slow"], "0ms");
    assert.equal(mode["--dsw-alias-button-ghost-active-border"], "transparent");
    assert.equal(mode["--dsw-menu-backdrop-filter"], "none");
    assert.equal(mode["--dsw-mask-blur"], "none");
  }
  assert.match(SURFACE_STYLE, /body nav div:has\(> button\[aria-current="page"\]\)/);
  assert.match(SURFACE_STYLE, /body button:disabled/);
  assert.match(SURFACE_STYLE, /transition-duration:\s*0ms/);
  assert.deepEqual(DARK_TOKENS, generatedTokens.DARK_TOKENS);
  assert.deepEqual(LIGHT_TOKENS, generatedTokens.LIGHT_TOKENS);
  assert.deepEqual(OVERRIDES, generatedTokens.OVERRIDES);
  assert.equal(SURFACE_STYLE, generatedTokens.SURFACE_STYLE);
});

test("apply uses ctx.theme.overrideTokens with dual non-empty { light, dark } overrides and cleans up", () => {
  const layers = new Map();
  const theme = {
    overrideTokens(source, tokens) {
      for (const [name, modes] of Object.entries(tokens)) {
        assert.equal(typeof modes.light, "string", `${name}.light must be string`);
        assert.equal(typeof modes.dark, "string", `${name}.dark must be string`);
        assert.ok(modes.light.length > 0, `${name}.light must be non-empty`);
        assert.ok(modes.dark.length > 0, `${name}.dark must be non-empty`);
      }
      const entry = { tokens };
      layers.set(source, entry);
      return () => { if (layers.get(source) === entry) layers.delete(source); };
    },
  };
  const doc = createFakeDocument();
  withDocument(doc, () => {
    const { ctx, disposeAll } = createCtx(theme);
    exported.apply(ctx);
    assert.ok(layers.has("dsh-dracula-theme"));
    assert.equal(layers.get("dsh-dracula-theme").tokens, OVERRIDES);
    assert.equal(doc.head.children.length, 1);
    assert.ok("data-dsh-dracula-surfaces" in doc.head.children[0].attrs);
    disposeAll();
    assert.equal(layers.size, 0);
    assert.equal(doc.head.children.length, 0);
  });
});

test("legacy host fallback registers dark theme without hijacking light preference", async () => {
  const registered = [];
  let preference = "light";
  const theme = {
    register(def) { registered.push(def); return () => { registered.pop(); }; },
    getTheme() { return { preference, active: { id: "light", colorScheme: "light" } }; },
    setTheme(id) { preference = id; },
  };
  withDocument(createFakeDocument(), () => {
    const { ctx, disposeAll } = createCtx(theme);
    exported.apply(ctx);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].tokens, DARK_TOKENS);
    disposeAll();
  });
  await Promise.resolve();
  assert.equal(preference, "light");
});

test("M3 dual-theme surface ladders are strictly monotonic and WCAG AA contrast passes", () => {
  const darkLadder = [
    M3_ROLES.dark.surfaceContainerLowest,
    M3_ROLES.dark.surface,
    M3_ROLES.dark.surfaceContainerLow,
    M3_ROLES.dark.surfaceContainer,
    M3_ROLES.dark.surfaceContainerHigh,
    M3_ROLES.dark.surfaceContainerHighest,
    M3_ROLES.dark.surfaceBright,
  ].map(relativeLuminance);
  for (let i = 1; i < darkLadder.length; i++) {
    assert.ok(darkLadder[i] > darkLadder[i - 1], `dark ladder must ascend at step ${i}`);
  }

  const lightLadder = [
    M3_ROLES.light.surfaceContainerLowest,
    M3_ROLES.light.surface,
    M3_ROLES.light.surfaceContainerLow,
    M3_ROLES.light.surfaceContainer,
    M3_ROLES.light.surfaceContainerHigh,
    M3_ROLES.light.surfaceContainerHighest,
  ].map(relativeLuminance);
  for (let i = 1; i < lightLadder.length; i++) {
    assert.ok(lightLadder[i] < lightLadder[i - 1], `light ladder must descend at step ${i}`);
  }

  for (const [mode, r] of [["dark", M3_ROLES.dark], ["light", M3_ROLES.light]]) {
    for (const [label, fg, bg] of [
      ["onSurface/surface", r.onSurface, r.surface],
      ["onSurfaceVariant/surfaceContainer", r.onSurfaceVariant, r.surfaceContainer],
      ["onSurfaceSubtle/surfaceContainerHigh", r.onSurfaceSubtle, r.surfaceContainerHigh],
      ["onPrimary/primary", r.onPrimary, r.primary],
      ["onPrimaryContainer/primaryContainer", r.onPrimaryContainer, r.primaryContainer],
      ["onSecondaryContainer/secondaryContainer", r.onSecondaryContainer, r.secondaryContainer],
      ["onError/error", r.onError, r.error],
      ["onDisabled/disabledContainer", r.onDisabled, r.disabledContainer],
    ]) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `${mode} ${label} failed AA: ${ratio.toFixed(2)}:1`);
    }
  }
});

const STYLES_DIR = resolveStylesDir();
test("covers 100% of BOTH dark and light DSH tokens across all 4 core stylesheets with zero unknown names", {
  skip: !STYLES_DIR && "DSH ui-theme styles directory not found",
}, () => {
  const declared = new Set();
  for (const file of readdirSync(STYLES_DIR).filter((f) => f.endsWith(".css"))) {
    for (const block of parseCssBlocks(readFileSync(join(STYLES_DIR, file), "utf8"))) {
      for (const prop of block.props) declared.add(prop.name);
    }
  }
  const unknown = Object.keys(OVERRIDES).filter((name) => !declared.has(name));
  assert.deepEqual(unknown, [], `Unknown tokens: ${unknown.join(", ")}`);

  const sheets = ["design-platform.css", "shiki.css", "onboarding.css", "gradient-shadow-text.css"];
  const isTypography = (k) => k.startsWith("--dsw-font-") || k.startsWith("--dsh-content-font") || k.startsWith("--dsh-code-font");
  const darkAliases = new Map();
  const lightAliases = new Map();
  const darkDecls = [];
  const lightDecls = [];
  for (const sheet of sheets) {
    for (const block of parseCssBlocks(readFileSync(join(STYLES_DIR, sheet), "utf8"))) {
      const isDark = block.selector.includes("body[data-ds-dark-theme]");
      const isLight = !block.selector.includes("data-ds-dark-theme") && (block.selector === "body" || block.selector === ":root" || block.selector === "html[data-platform='darwin'] body");
      for (const prop of block.props) {
        if (prop.name.startsWith("--dsw-static-") || isTypography(prop.name)) continue;
        if (isDark) { darkAliases.set(prop.name, prop.value); darkDecls.push({ sheet, selector: block.selector, ...prop }); }
        else if (isLight) { lightAliases.set(prop.name, prop.value); lightDecls.push({ sheet, selector: block.selector, ...prop }); }
      }
    }
  }
  const checkCovered = (decls, aliases, tokMap) => {
    const isCov = (name, seen = new Set()) => {
      if (tokMap[name]) return true;
      if (seen.has(name)) return false;
      seen.add(name);
      const expr = aliases.get(name);
      if (!expr) return false;
      const refs = [...expr.matchAll(/var\((--[a-zA-Z0-9-]+)/g)].map((m) => m[1]);
      return refs.length > 0 && refs.every((r) => isCov(r, seen));
    };
    return decls.filter((d) => !isCov(d.name)).map((d) => `${d.sheet} (${d.selector}): ${d.name} -> ${d.value}`);
  };
  assert.deepEqual(checkCovered(darkDecls, darkAliases, DARK_TOKENS), []);
  assert.deepEqual(checkCovered(lightDecls, lightAliases, LIGHT_TOKENS), []);
});
