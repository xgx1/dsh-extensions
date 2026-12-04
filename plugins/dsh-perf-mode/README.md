# dsh-perf-mode

Disables CSS animations, transitions, smooth scrolling, and backdrop blur in the DSH web GUI while staying 100% harmonized with Light, Dark, and custom themes (such as `dsh-dracula-theme`).

## What it does

Inside a single `ctx.effect` lifecycle boundary, the browser half installs and cleanly tears down:

1. **Global stylesheet (`<style data-dsh-perf-mode>`)**:
   - Sets `animation: none`, `transition: none`, and `scroll-behavior: auto` across all elements and pseudo-elements.
   - Overrides `--dsw-menu-backdrop-filter: none` on `html body` (beating `body` in `gradient-shadow-text.css`) and disables `backdrop-filter` globally.
   - Rebinds translucent menu, group-header, and toolbar fills (`--dsw-menu-surface-fill`, `--dsw-alias-menu-group-header-fill`, `--dsw-alias-button-tool-bar-*`) to opaque semantic theme tokens (`--dsw-alias-bg-overlay`, `--dsw-alias-bg-layer-2`, `--dsw-alias-bg-layer-1`) with zero hardcoded RGB grays.
2. **WebIDL-safe script overrides**:
   - Zeroes `Element.prototype.animate` timing options (`duration`, `delay`, `endDelay`) when supported.
   - Forces `{ behavior: "auto" }` on 1-arg dictionary calls to `Element.prototype.{scrollIntoView,scroll,scrollTo,scrollBy}` and `window.{scroll,scrollTo,scrollBy}` while preserving exact 0-arg, 1-arg, and 2-arg `(x, y)` WebIDL overloads.
   - Restores prototypes on dispose only when still top-of-stack (`proto[method] === wrapper`).

## Install

```sh
dsh plugin --profile web add link:<path-to-dsh-perf-mode>
```

## Test

```sh
npm test   # node --test tests/
```
