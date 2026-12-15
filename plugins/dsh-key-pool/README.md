# dsh-key-pool

DSH 侧边栏的「API 池」面板：把本地 auto-router（`~/.dsh/bin/auto-router.mjs`）
里每个模型账号池的实时状态显示出来——每 key 并发占用、冷却倒计时、已转发请求数、最近成功时间、
上游额度读数、最近错误。

## 形态

- 宿主半边（`lib/index.js`）是空载入壳：面板数据由浏览器直接向 auto-router 取，宿主不注册服务或路由。
- 浏览器半边（`lib/client.js`）手写 CJS，走 shell 的 `window.__ModuleLoader__` 契约，只依赖 `react`。
  没有构建链：改完 `lib/client.js` 重启 `dsh-web` 即生效。
- 注册两个 slot：`sidebar.panellist`（侧边栏「API 池」图标，order 14）与 `main`（主面板，key `key-pool`）。

## 依赖的数据源

`GET http://127.0.0.1:<routerPort>/status`，由 `dsh-auto-router.service` 提供（见 `~/.dsh/bin/auto-router.mjs`）。
`<routerPort>` 由 GUI 的 `window.location.port` 决定：10001→10003、10002→10004（Linux，主实例与梨子实例），3080→10003（Windows，2026-12-15 起与 Linux 主实例共用 10003）；映射表在 `lib/client.js` 的 `ROUTER_PORT_BY_UI_PORT`。
auto-router 没跑时面板顶部显示「连不上 auto-router」，不影响 GUI 其余部分。

## 安装

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加
   `"dsh-key-pool": "link:../../../projects/MyAI/dsh-extensions/plugins/dsh-key-pool"`，
   并在 `dsh.profile.bundles` 里加 `"dsh-key-pool"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. `systemctl --user restart dsh-web.service`

## 自检

```bash
node tests/selftest.cjs   # 校验模块契约与两个 slot 的注册形状，不需要浏览器
```

## 出处

- slot 注册写法照 `dsh-task-manager`（`src/client/index.tsx` 的 `sidebar.panellist` / `main` 双注册）。
- 「宿主空壳 + 浏览器真身」的包形态照 `dsh-dracula-theme`。
- 面板数据模型来自 `~/.dsh/bin/auto-router.mjs` 的 `/status` 契约。
