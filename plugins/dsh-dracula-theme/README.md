# dsh-dracula-theme

DSH Web GUI 的 **Material Design 3（Fidelity 变体，种子色 `#bd93f9`）深浅双主题**设计系统覆盖层——纯 profile-bundle 扩展，**零官方源码修改**、零 JS 运行时依赖。全部设计系统真源（M3 角色表、255 个深浅双主题 DSH/Shiki/圆角/动效令牌、WCAG 2.1 双主题对比度引擎、表面阶梯单调校验、DSH 样式表深浅 100% 覆盖审计与确定性 JS 生成器）均由 `rust/`（`dsh-dracula-theme-core`）实现；手写 JS（`src/client.js`）仅保留极薄的 DSH `ctx.theme` 交互边界。

## 架构

- **`rust/`（`dsh-dracula-theme-core`）**：
  - `rust/src/palette.rs`：`DARK_SCHEME` 与 `LIGHT_SCHEME`（与 `pstool-gpui` / `captcha-solver` 同源的 M3 Fidelity `#bd93f9` 角色表）、255 个深浅双主题 DSH 令牌映射、M3 控件刻度常量（高度 `40/32px`、圆角 `8/12/16px` + 弹窗 `28px`）与 `SURFACE_STYLE`（发布 `--md-sys-*` 角色令牌 + 禁用态 AA 对比度 + 零动效 + 导航选中容器化规则）的唯一真源。
  - `rust/src/wcag.rs`：精确 WCAG 2.1 sRGB 相对亮度对比度引擎（支持 `#rrggbb` 与 `rgb/rgba` Alpha 合成），校验深浅双主题共 152 对文本（含 `on_disabled / disabled_container`）≥ 4.5:1 AA、18 对 UI ≥ 3.0:1 AA，以及 M3 表面阶梯与静态灰阶单调性。
  - `rust/src/coverage.rs`：解析并审计 `design-platform.css`、`shiki.css`、`onboarding.css`、`gradient-shadow-text.css` 中 **Dark 与 Light 两套主题 100% 视觉令牌覆盖率**，并保证 0 未知令牌名。
  - `rust/src/emit.rs` + `rust/src/main.rs`：先过 WCAG 与单调性门禁再原子生成 `lib/tokens.generated.js`（ES Module）与 `lib/client.js`（自包含经典 `<script>` combo 包，兼容 DSH `buildComboScript` 拼接加载，不含顶层 ESM `import`/`export`）。
- **`src/client.js`**：约 59 行的纯薄 DSH 浏览器交互边界——仅负责 `ctx.theme.overrideTokens("dsh-dracula-theme", OVERRIDES)`（含无劫持旧宿主 `register` 回退与 `disposed` 守卫）和 `<style data-dsh-dracula-surfaces>` 的 `ctx.effect` 生命周期。

## 三层设计契约

1. **令牌层**：全部角色采用 M3 标准命名（`surface` / `surface-container-*` / `on-surface*` / `primary*` / `secondary-container` / `error*` / `disabled-container` / `on-disabled`），深浅双主题全量覆盖，并向所有 DSH 插件暴露 `--md-sys-color-*`、`--md-sys-shape-corner-*`、`--md-sys-control-height*`。
2. **控件层**：圆角收口至 3 档控制刻度（`8 / 12 / 16px`）+ 弹窗 `28px`；禁用控件用 `on-disabled / disabled-container` 替代 `opacity: 0.4` 达成 WCAG AA；过渡与装饰性动画归零，仅保留 `hover`/`active` 瞬态色变。
3. **外壳层**：侧栏与主画布按 M3 表面容器层级分离，激活导航项（`button[aria-current="page"]`）使用 `secondary-container` 容器填充而非描边，菜单采用不透明高阶容器面并关闭玻璃模糊。

## 构建与自检

```sh
nub run build         # Rust 校核深浅 WCAG + 单调性，原子生成 lib/tokens.generated.js 与 lib/client.js
nub run rust:test     # cargo test --manifest-path rust/Cargo.toml
nub run rust:clippy   # cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings
nub run test          # Rust 全量测试 + node --test tests/
cargo run --manifest-path rust/Cargo.toml --release -- check ../../../deepseek-harness-dev/packages/client
```
