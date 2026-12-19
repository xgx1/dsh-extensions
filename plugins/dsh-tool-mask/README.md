# dsh-tool-mask

按名单把工具从当前 agent 的继承工具集里 deny 掉（`agent.ctx.tools.restrict({ deny })`）。
目前用于给 `dsh-ego-browser` 的 33 个 `ego_*` 工具裁剪子集（插件本身没有工具过滤配置）。

配置（cordis）：`deny = ["ego_login_import", ...]`。在 `~/.dsh/profiles/web/cordis.patch.toml` 里插入条目，
并把本目录软链到 `~/.dsh/profiles/web/node_modules/dsh-tool-mask`。

## 注意

`tools.restrict()` 会同步发出 `tools/change`，而本插件也监听 `tools/change` 来补遮新建 agent。
监听里若直接再 `restrict` 会递归触发自身直到栈溢出，并把并发工具查询污染成
`tool registry inclusion cycle reaches ctx.tools`。刷新逻辑必须带重入守卫（见 `lib/index.js` 的
`refreshing` 与 `test/index.test.mjs`）；没有守卫时禁止在新事件监听里同步改 restriction。

测试：`node --test test/*.test.mjs`
