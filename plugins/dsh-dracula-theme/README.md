# dsh-dracula-theme

DSH Web GUI 的官方 **Dracula** 暗色设计系统覆盖层——纯 profile-bundle 扩展，**零官方源码修改**、无构建步骤、无运行时依赖、WCAG 2.1 AA 对比度验证。

## 特性

- **官方 `ctx.theme.overrideTokens` 接入**：以 `{ light: "", dark: value }` 形式叠加在暗色模式上——**Dark** 与 **System（暗色）** 呈现完整 Dracula，**Settings → Appearance** 原生可用，切回 **Light** 零泄漏恢复内置浅色；卸载或 HMR 时经 `ctx.effect` 干净释放。
- **旧宿主安全回退**：当宿主尚无 `overrideTokens` 时自动回退到 `theme.register("dracula")`，带 `disposed` 守卫且不挂载 `theme/change` 劫持循环，绝不抢回用户的 Light/Dark 切换。
- **100% 暗色 token 覆盖**：覆盖 `design-platform.css`、`shiki.css`、`onboarding.css`、`gradient-shadow-text.css` 中全部 `body[data-ds-dark-theme]` 视觉变量（含单调表面层级、静态色阶、渐进边框、滚动条、JSON 树、Diff、思考渐变、Onboarding 与 macOS vibrancy 侧栏），以及严格限定在 `body[data-ds-dark-theme]` 下的 `<style data-dsh-dracula-surfaces>`（`::selection`、`caret-color`、`a { text-underline-offset }`）。
- **WCAG 2.1 AA 校核**：所有正文/按钮/徽章/Toast/Tooltip/侧栏/代码高亮/Diff/选区对比度 ≥ 4.5:1，滚动条/焦点环/开关滑块/L4 边框对比度 ≥ 3.0:1。

## 安装

```sh
dsh plugin --profile web add link:<path-to-dsh-dracula-theme>
```

装完刷新页面即可生效；后续修改 `lib/client.js` 由客户端 HMR 热替换。

## 自检

```sh
npm test   # node --test tests/
```

可通过环境变量 `DSH_CLIENT_ROOT` 指定 DSH `packages/client` 或 `ui-theme/src/styles` 路径；未指定时默认相对仓库定位 `../../../deepseek-harness-dev/packages/client/ui-theme/src/styles`。
