# dsh-dracula-theme

DSH Web GUI 的官方 **Dracula** 暗色设计系统覆盖层——纯 profile-bundle 扩展，**零官方源码修改**、零 JS 运行时依赖。全部设计系统真源（色板、167 个暗色 token、WCAG 2.1 对比度引擎、单调阶梯校验、DSH 样式表 100% 覆盖审计与确定性 JS 生成器）均由 `rust/`（`dsh-dracula-theme-core`）实现；手写 JS（`src/client.js`）仅保留极薄的 DSH `ctx.theme` 交互边界。

## 架构

- **`rust/`（`dsh-dracula-theme-core`）**：
  - `rust/src/palette.rs`：官方 Dracula `PALETTE`（32 色）、全部 167 个经校核的 `TOKENS` 与暗色作用域 `SURFACE_STYLE` 的唯一真源。
  - `rust/src/wcag.rs`：精确 WCAG 2.1 sRGB 相对亮度对比度计算器（支持 `#rrggbb` 与 `rgb/rgba` Alpha 合成）、57 对 AA/AAA 对比度校验（`verify_wcag`）以及表面层级/中性灰阶单调性校验（`verify_monotonic_ramps`）。
  - `rust/src/coverage.rs`：DSH CSS `body[data-ds-dark-theme]` 解析与 100% 暗色 token 覆盖审计（`design-platform.css`、`shiki.css`、`onboarding.css`、`gradient-shadow-text.css`）。
  - `rust/src/emit.rs` + `rust/src/main.rs`：先过 WCAG 与单调性门禁再原子生成 `lib/tokens.generated.js`（ES Module）与 `lib/client.js`（自包含经典 `<script>` combo 包，兼容 DSH `buildComboScript` 拼接加载，不含顶层 ESM `import`/`export`）。
- **`src/client.js`**：约 58 行的纯薄 DSH 浏览器交互边界——仅负责 `ctx.theme.overrideTokens("dsh-dracula-theme", OVERRIDES)`（含无劫持旧宿主 `register` 回退与 `disposed` 守卫）和 `<style data-dsh-dracula-surfaces>` 的 `ctx.effect` 生命周期。

## 特性

- **官方 `ctx.theme.overrideTokens` 接入**：以 `{ light: "", dark: value }` 形式叠加在暗色模式上——**Dark** 与 **System（暗色）** 呈现完整 Dracula，**Settings → Appearance** 原生可用，切回 **Light** 零泄漏恢复内置浅色；卸载或 HMR 时经 `ctx.effect` 干净释放。
- **旧宿主安全回退**：当宿主尚无 `overrideTokens` 时自动回退到 `theme.register("dracula")`，带 `disposed` 守卫且不挂载 `theme/change` 劫持循环，绝不抢回用户的 Light/Dark 切换。
- **100% 暗色 token 覆盖**：覆盖 `design-platform.css`、`shiki.css`、`onboarding.css`、`gradient-shadow-text.css` 中全部 `body[data-ds-dark-theme]` 视觉变量，以及严格限定在 `body[data-ds-dark-theme]` 下的 `<style data-dsh-dracula-surfaces>`（`::selection`、`caret-color`、`a { text-underline-offset }`）。
- **WCAG 2.1 AA 校核**：所有 48 对正文/按钮/徽章/Toast/Tooltip/侧栏/代码高亮/Diff/选区对比度 ≥ 4.5:1，9 对滚动条/焦点环/开关滑块/L4 边框对比度 ≥ 3.0:1；未通过校核时 `emit` 拒绝写出产物。

## 安装

```sh
dsh plugin --profile web add link:<path-to-dsh-dracula-theme>
```

装完刷新页面即可生效；修改 `rust/src/palette.rs` 或 `src/client.js` 后运行 `nub run build` 重新生成 `lib/tokens.generated.js` 与 `lib/client.js`，客户端 HMR 即时热替换。

## 构建与自检

```sh
nub run build         # Rust 校核 WCAG + 单调性，原子生成 lib/tokens.generated.js 与 lib/client.js
nub run rust:test     # cargo test --manifest-path rust/Cargo.toml
nub run rust:clippy   # cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings
nub run test          # Rust 全量测试 + node --test tests/
cargo run --manifest-path rust/Cargo.toml --release -- check ../../../deepseek-harness-dev/packages/client
```

可通过环境变量 `DSH_CLIENT_ROOT` 指定 DSH `packages/client` 或 `ui-theme/src/styles` 路径；未指定时 JS 测试默认相对仓库定位 `../../../deepseek-harness-dev/packages/client/ui-theme/src/styles`。
