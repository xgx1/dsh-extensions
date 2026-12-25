# dsh-context-groups

把 `~/.dsh/skills/` 的技能与 MCP 连接按命名组收起来：默认只把组目录和描述交给模型，调用 `load_group` 后才放出该组技能目录并挂载该组 MCP。每个会话的右侧栏提供只读的分组清单页。

分组只作用于 `~/.dsh/skills`（`user-dsh` 源）。项目级 `.dsh/skills`、`.agents/skills`、bundled/runtime 与插件提供的技能不参与分组，始终保持可见。

## 行为

- `load_group` 按组 id 加载（一次可传多个）；同一会话内重复加载是幂等的。
- 已加载组的技能进入模型技能目录；未加载组和未分组用户技能不出现，但用户直接 `/技能名` 仍可调用。
- 带 `pinned = true` 的组在会话创建时自动加载，技能目录从一开始就包含其成员。
- MCP 服务器只在所属组加载后才创建连接并注册工具；卸载组需新会话（会话内存态，不做 unload）。
- `excluded_skills` 技能在模型目录、`skill` 工具和用户 `/名称` 三层都不可见。
- `always_visible` 里的技能名模式即使属于 `~/.dsh/skills` 也不受分组隐藏（用于临时豁免）。
- 分组配置里所有 MCP serverName 必须唯一；同名即拒绝启动，避免跨组争用。

## 配置

默认读取 `~/.dsh/context-groups.toml`，可用插件配置 `configPath` 覆盖。文件示例：

```toml
catalog_description_max_length = 100
excluded_skills = ["legacy-skill"]
always_visible = ["emergency-*"]

[[groups]]
id = "base"
name = "基础常驻"
description = "每次会话自动加载的通用原则。"
pinned = true
skills = ["speak-human", "verification-before-completion"]

[[groups]]
id = "ue"
name = "Unreal 工作流"
description = "UE 相关技能与 MCP。"
skill_roots = ["/mnt/Storage/projects/MyAI/dsh-extensions/skills/self-ue"]

[[groups.mcp]]
serverName = "ue"
toolLoading = "on-demand"
transport = "streamable-http"
url = "http://127.0.0.1:8000/mcp"
```

规则：

- `id` 匹配 `[a-z0-9][a-z0-9_-]*`，不能重复。
- `skills` 是精确名字或只支持 `*` / `?` 的短模式；先匹配各组的 `skills`，再按 `skill_roots` 的目录包含关系匹配。
- `skill_roots` 同时按原始路径与 realpath 判断，`~` 会展开，所以 `~/.dsh/skills` 里的软链能命中来源仓。
- `[[groups.mcp]]` 的表原样交给 `@deepseek-ai/dsh-mcp-client`；里面必须含 `serverName`。
- `catalog_description_max_length` 默认 100（沿用旧 `tool-skill` 配置），结束把描述截短省上下文。
- 没被任何组匹配的 `user-dsh` 技能不会进模型目录；需要时写进某组或加进 `always_visible`。

## 浏览器面板

- 跟随会话：注册右侧栏页类型 `contextGroups`（id `dsh-context-groups/panel`），从会话 header 的分组按钮或右侧栏引导页打开；不再占用左侧栏面板列表。
- 提示词鼓励模型主动加载：每个任务开头、任务换领域时对照组描述一次性加载所有匹配组，拿不准就加载。
- 显示组名、id、描述、技能成员、来源根、MCP 状态与当前会话是否已加载。
- 每 3 秒轮询 `GET /plugins/dsh-context-groups/state?sessionId=...`；不提供任何加载/修改操作。
- 宿主插件没有当前会话状态时面板仍显示配置目录，并明确提示已加载状态可能为未加载。

## 文件与构建

- `src/config.ts`：TOML 解析与技能匹配。
- `src/policy.ts`：纯技能可见性策略，单测覆盖。
- `src/skill.ts`：从官方 `@deepseek-ai/dsh-tool-skill` 复制的技能目录与 `skill` 工具实现，附加可见性策略挂钩；升级官方包时需对照 diff。
- `src/index.ts`：`load_group`、会话内存状态、按需 MCP 挂载、状态路由。
- `src/client/`：React 浏览器面板与样式；`src/protocol.ts` 是两边共享的响应类型。
- 构建：`npm run build`（宿主 ESM + 浏览器 CJS，走 `__ModuleLoader__` 契约）；检查：`npm run typecheck && npm test`。

## 与官方 tool-skill 的冲突

本插件自带 `skill` 工具与上下文目录，因此启用它的 profile / preset 必须停用官方 `@deepseek-ai/dsh-tool-skill`，否则会重复注册工具并产出两套目录。`@deepseek-ai/dsh-skill-filesystem` 仍保留，负责发现用户/项目/插件技能；OpenViking 自己的技能 provider 也仍在其插件内挂载。

## Known Limitations and Deferred Work

- 加载状态是每会话内存态，重启或新会话重置；不支持卸载已加载组。
- MCP 在组加载时异步连接，状态面板只反映宿主观测到的最近状态；连接失败不会回滚技能可见性。
- 浏览器面板轮询而非推送；非活动页面暂停轮询，回到前台立即刷新。
- 技能成员快照按会话后台读取并缓存一次；会话内新装的技能要新会话才显示。
- `src/skill.ts` 是官方实现的 vendored fork，需要跟随官方 `tool-skill` 的安全/协议修复。
