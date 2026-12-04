// dsh-perf-mode verification suite: CSS tokens, WebIDL scroll overloads, animate zeroing, and ctx.effect lifecycle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply as hostApply } from '../lib/index.js';

let spec;
globalThis.window = { __ModuleLoader__: { load: (s) => { spec = s; } } };
await import('../lib/client.js');

const exported = spec.factory(() => { throw new Error("dsh-perf-mode does not require runtime modules"); });
const { apply, STYLE } = exported;

function createFakeEnv({ withAnimate = true, windowOnProto = false } = {}) {
  const calls = [];
  const record = (label) => function (...args) {
    calls.push({ label, self: this, argc: arguments.length, args });
    return label;
  };

  const origElement = globalThis.Element;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  class FakeElement {}
  if (withAnimate) FakeElement.prototype.animate = record("Element.animate");
  FakeElement.prototype.scrollIntoView = record("Element.scrollIntoView");
  FakeElement.prototype.scroll = record("Element.scroll");
  FakeElement.prototype.scrollTo = record("Element.scrollTo");
  FakeElement.prototype.scrollBy = record("Element.scrollBy");

  let fakeWindow;
  if (windowOnProto) {
    class FakeWindow {}
    FakeWindow.prototype.scroll = record("window.scroll");
    FakeWindow.prototype.scrollTo = record("window.scrollTo");
    FakeWindow.prototype.scrollBy = record("window.scrollBy");
    fakeWindow = new FakeWindow();
  } else {
    fakeWindow = {
      scroll: record("window.scroll"),
      scrollTo: record("window.scrollTo"),
      scrollBy: record("window.scrollBy"),
    };
  }

  const nodes = [];
  const fakeDoc = {
    head: {
      children: nodes,
      append(node) { nodes.push(node); },
      querySelectorAll(sel) {
        const m = sel.match(/^style\[([^\]]+)\]$/);
        if (!m) return [];
        return nodes.filter((n) => n.tagName === "STYLE" && m[1] in n.attrs);
      },
    },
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

  globalThis.Element = FakeElement;
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;

  return {
    calls,
    FakeElement,
    fakeWindow,
    fakeDoc,
    natives: {
      animate: FakeElement.prototype.animate,
      scrollIntoView: FakeElement.prototype.scrollIntoView,
      scroll: FakeElement.prototype.scroll,
      scrollTo: FakeElement.prototype.scrollTo,
      scrollBy: FakeElement.prototype.scrollBy,
      winScroll: fakeWindow.scroll,
      winScrollTo: fakeWindow.scrollTo,
      winScrollBy: fakeWindow.scrollBy,
    },
    restoreGlobals() {
      if (origElement === undefined) delete globalThis.Element;
      else globalThis.Element = origElement;
      globalThis.window = origWindow;
      if (origDocument === undefined) delete globalThis.document;
      else globalThis.document = origDocument;
    },
  };
}

function mountWithCtx() {
  const effects = [];
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
  };
  apply(ctx);
  return {
    effects,
    dispose() {
      for (const e of [...effects].reverse()) e.dispose?.();
    },
  };
}

test("host entry and client module metadata are intact", () => {
  assert.equal(typeof hostApply, "function");
  assert.equal(hostApply(), undefined);
  assert.equal(spec.id, "dsh-perf-mode");
  assert.equal(typeof apply, "function");
  assert.equal(typeof STYLE, "string");
});

test("STYLE disables backdrop blur on html body and uses only semantic theme tokens (no hardcoded RGB grays)", () => {
  assert.doesNotMatch(STYLE, /:root\s*\{[^}]*--dsw-menu-backdrop-filter/, "must not put --dsw-menu-backdrop-filter on dead :root");
  assert.match(STYLE, /html body\s*\{[^}]*--dsw-menu-backdrop-filter:\s*none;/);
  assert.doesNotMatch(STYLE, /rgb\(/i, "must not hardcode rgb() colors that clash with Dracula or custom themes");
  assert.doesNotMatch(STYLE, /color-mix\(/i, "must not hardcode color-mix neutral grays");
  assert.match(STYLE, /--dsw-menu-surface-fill:\s*var\(--dsw-alias-bg-overlay,\s*var\(--dsw-alias-bg-layer-2\)\)/);
  assert.match(STYLE, /--dsw-alias-menu-group-header-fill:\s*var\(--dsw-alias-bg-layer-2\)/);
  assert.match(STYLE, /--dsw-alias-button-tool-bar-fill:\s*var\(--dsw-alias-bg-layer-2\)/);
  assert.match(STYLE, /--dsw-alias-button-tool-bar-fill-invisible:\s*var\(--dsw-alias-bg-layer-1\)/);
  assert.match(STYLE, /--dsw-alias-button-tool-bar-hover:\s*var\(--dsw-alias-bg-overlay,\s*var\(--dsw-alias-bg-layer-2\)\)/);
});

test("scrollTo, scrollBy, scroll, scrollIntoView preserve exact WebIDL 0/1/2-arg overload counts", () => {
  const env = createFakeEnv();
  try {
    const mounted = mountWithCtx();
    const el = new env.FakeElement();

    // 1-arg dictionary overload must pass argc === 1 (never 2 with trailing undefined!)
    const opts = { top: 240, behavior: "smooth" };
    el.scrollTo(opts);
    el.scrollBy({ left: 12, behavior: "smooth" });
    el.scroll({ top: 10, behavior: "smooth" });
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    env.fakeWindow.scrollTo({ top: 500, behavior: "smooth" });
    env.fakeWindow.scrollBy({ top: -40, behavior: "smooth" });
    env.fakeWindow.scroll({ left: 0, behavior: "smooth" });
    assert.equal(opts.behavior, "smooth", "must not mutate caller options object");

    // 2-arg numeric (x, y) overload must pass untouched with argc === 2
    el.scrollTo(0, 320);
    el.scrollBy(10, -20);
    el.scroll(5, 15);
    env.fakeWindow.scrollTo(0, 800);
    env.fakeWindow.scrollBy(0, 120);
    env.fakeWindow.scroll(1, 2);

    // 0-arg and primitive 1-arg calls
    el.scrollIntoView();
    el.scrollIntoView(false);
    el.scrollTo({ top: 99 });

    assert.deepEqual(
      env.calls.map((c) => [c.label, c.argc, c.args]),
      [
        ["Element.scrollTo", 1, [{ top: 240, behavior: "auto" }]],
        ["Element.scrollBy", 1, [{ left: 12, behavior: "auto" }]],
        ["Element.scroll", 1, [{ top: 10, behavior: "auto" }]],
        ["Element.scrollIntoView", 1, [{ block: "center", behavior: "auto" }]],
        ["window.scrollTo", 1, [{ top: 500, behavior: "auto" }]],
        ["window.scrollBy", 1, [{ top: -40, behavior: "auto" }]],
        ["window.scroll", 1, [{ left: 0, behavior: "auto" }]],
        ["Element.scrollTo", 2, [0, 320]],
        ["Element.scrollBy", 2, [10, -20]],
        ["Element.scroll", 2, [5, 15]],
        ["window.scrollTo", 2, [0, 800]],
        ["window.scrollBy", 2, [0, 120]],
        ["window.scroll", 2, [1, 2]],
        ["Element.scrollIntoView", 0, []],
        ["Element.scrollIntoView", 1, [false]],
        ["Element.scrollTo", 1, [{ top: 99 }]],
      ],
    );
    mounted.dispose();
  } finally {
    env.restoreGlobals();
  }
});

test("Element.prototype.animate zeroes timing options and safely skips when animate is absent", () => {
  const env = createFakeEnv({ withAnimate: true });
  try {
    const mounted = mountWithCtx();
    const el = new env.FakeElement();
    const frames = [{ opacity: 0 }, { opacity: 1 }];
    const opts = { duration: 300, delay: 50, endDelay: 25, fill: "forwards" };
    el.animate(frames);
    el.animate(frames, 250);
    el.animate(frames, opts);
    assert.equal(opts.duration, 300, "must not mutate caller animation options");
    assert.deepEqual(
      env.calls.map((c) => c.args),
      [
        [frames, { duration: 0 }],
        [frames, { duration: 0 }],
        [frames, { duration: 0, delay: 0, endDelay: 0, fill: "forwards" }],
      ],
    );
    mounted.dispose();
  } finally {
    env.restoreGlobals();
  }

  const noAnim = createFakeEnv({ withAnimate: false });
  try {
    const mounted = mountWithCtx();
    assert.equal(noAnim.FakeElement.prototype.animate, undefined);
    assert.doesNotThrow(() => mounted.dispose());
  } finally {
    noAnim.restoreGlobals();
  }
});

test("ctx.effect controls install, dispose, re-apply deduplication, prototype restoration, and stacked-wrapper safety", () => {
  const env = createFakeEnv({ windowOnProto: true });
  try {
    // Deferred ctx.effect proves nothing mutates before the effect runs
    let runEffect;
    apply({ effect(fn) { runEffect = fn; } });
    assert.equal(env.fakeDoc.head.children.length, 0, "style must not be appended outside ctx.effect");
    assert.equal(env.FakeElement.prototype.scrollTo, env.natives.scrollTo, "prototypes must not be patched outside ctx.effect");

    // Run effect
    const dispose1 = runEffect();
    assert.equal(env.fakeDoc.head.children.length, 1);
    assert.ok("data-dsh-perf-mode" in env.fakeDoc.head.children[0].attrs);
    assert.notEqual(env.FakeElement.prototype.scrollTo, env.natives.scrollTo);
    assert.notEqual(env.fakeWindow.scrollTo, env.natives.winScrollTo);

    // Re-apply cleanly deduplicates style and restores on dispose
    dispose1();
    assert.equal(env.fakeDoc.head.children.length, 0);
    assert.equal(env.FakeElement.prototype.scrollTo, env.natives.scrollTo);
    assert.equal(env.FakeElement.prototype.animate, env.natives.animate);
    assert.equal(Object.prototype.hasOwnProperty.call(env.fakeWindow, "scrollTo"), false, "inherited window method must be deleted on restore");
    assert.equal(env.fakeWindow.scrollTo, env.natives.winScrollTo);

    // Stacked-wrapper safety: if another plugin wraps on top, disposing perf-mode must NOT clobber it
    const dispose2 = runEffect();
    const perfScrollTo = env.FakeElement.prototype.scrollTo;
    const outerWrapper = function (...a) { return perfScrollTo.apply(this, a); };
    env.FakeElement.prototype.scrollTo = outerWrapper;
    dispose2();
    assert.equal(env.FakeElement.prototype.scrollTo, outerWrapper, "must not clobber a later stacked wrapper");
    assert.equal(env.FakeElement.prototype.scrollBy, env.natives.scrollBy, "unstacked methods still restore cleanly");
  } finally {
    env.restoreGlobals();
  }
});
