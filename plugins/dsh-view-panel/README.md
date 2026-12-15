# dsh-view-panel

DSH 侧边栏的「观察台」入口：点击后在主面板里用 iframe 直接加载本机 dsh-view
（`~/.dsh/bin/dsh-view.py`，`http://127.0.0.1:10005/`）——看别的桌面/窗口截图、活跃会话，
并可直接一键接手。

## 形态

- 宿主半边（`lib/index.js`）是空载入壳，不注册服务或路由。
- 浏览器半边（`lib/client.js`）手写 CJS，走 shell 的 `window.__ModuleLoader__` 契约，只依赖 `react`。
  没有构建链：改完 `lib/client.js` 重启 `dsh-web` 即生效。
- 注册两个 slot：`sidebar.panellist`（侧边栏「观察台」图标，id `dsh-view`，order 15，紧跟 API 池的 14）
  与 `main`（主面板，key `dsh-view`，整高分发的 iframe）。

## 依赖的数据源

`http://127.0.0.1:10005/`，由 `dsh-view.service` 提供（见 `~/.dsh/bin/dsh-view.py`）。
它没有设置 `X-Frame-Options` / CSP `frame-ancestors`，可被 10001 的 GUI 页面 iframe 嵌入；
iframe 内的 fetch 相对 10005 同源，无跨域问题。dsh-view 没跑时 iframe 显示浏览器自己的无法连接页。

## 安装

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加
   `"dsh-view-panel": "link:../../../projects/MyAI/dsh-extensions/plugins/dsh-view-panel"`,
   并在 `dsh.profile.bundles` 里加 `"dsh-view-panel"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. `~/.dsh/bin/dsh-all-restart.sh`

## 自检

```bash
node tests/selftest.cjs   # 校验模块契约、两个 slot 的注册形状与 iframe 地址，不需要浏览器
```

## 出处

- slot 注册写法照 `dsh-key-pool`（同目录，`sidebar.panellist` / `main` 双注册，order 14 → 本插件 15）。
- 面板内嵌 iframe 的形态照 `dsh-openviking-enhance` 的 StudioPanel。
