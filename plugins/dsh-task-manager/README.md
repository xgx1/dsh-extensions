# dsh-task-manager

DSH Web GUI 任务管理器（纯 profile-bundle 覆盖层，**零官方源码修改**）。宿主半侧负责任务持久化与 git worktree 操作，浏览器半侧提供一个「任务管理」主视图：新建对话框 → 任务列表 → 任务详情。

点击侧边栏图标行里的 **任务管理 / Task Commander** 入口（与「插件」「自动化任务」同一层级），主区域打开它自己的面板：新建任务对话框 → 任务列表 → 任务详情。

> 2026-11-16：入口从「侧栏标题下方的 DOM 注入按钮 + 借用 `conversation.view` 视图环」改成
> 真正的侧栏面板（`sidebar.panellist`）+ 自己的主面板（`main`）——与官方插件页同款注册方式，
> 不再抢对话视图的位置。

## 两层管理器（v0.6，ADR-0014）

任务台不再自己执行：**大管理器**（全局一个会话）判断项目归属，把任务交给**项目管理器**（每项目一个会话，git 根路径为主键），后者拆单、起执行会话、裁决下一步，把必须人拍板的问题落到卡片上。

| 环节 | 通道 |
|---|---|
| 指派（GUI → 大管理器） | `POST /plugins/dsh-task-manager/dispatch` `{text, cwd?, sources?}` → 预设 `task-console-global` 的会话 |
| 派单（大管理器 → 项目管理器） | 模型工具 `task_dispatch_project`（建卡 + 投简报），预设 `task-console-project` |
| 起执行会话 | `task_start_execution` / `POST /start-execution` `{taskId}`：**在 `task/<前 8 位>` 分支的独立 worktree 里**开普通会话（预设 `all`）+ 投开工简报，卡片转 in-progress（不是 git 仓库时退回项目目录） |
| 问题 / 下一步 | `task_question` / `task_next_step`（项目管理器写卡），面板「问题 / 下一步」两列筛出来 |
| 用户拍板 | 面板逐条答复 → `POST /answer` `{taskId, questionId, text}` → 写进卡片并投回该项目管理器 |
| 触发器订阅 | `task_project_sources` `{project, sources[]}`：订阅挂在**项目**上（`console` 文档），任务卡只记本单引用 |
| 管理器注册表 / 巡查 | `GET /console`；`task_console_state` 返回每项目未关单数 + 触发器，就是只读巡查面 |

两个预设写在 profile composition 里（id 与 `src/console.ts` 常量逐字绑定），工具面只有 `dsh-task-manager/tools`。**提问不是任务状态**（ADR-0012）：卡片留着「待我处理」徽标，状态照旧。

### 两个必踩的坑（都踩过，别再踩）

1. **管理器会话的 cwd 必须在 `agent-configs.yaml` 的 `projects` 里**，否则 `@deepseek-ai/dsh-agent-config` 按项目发放工具的策略会让它一个工具都看不到（会话照样建起来，模型只能把工具调用写成文本）。管理器统一住 `<DSH_HOME>/task-manager/console`，两个 home 里各有一条 `task-console` 配置（`tools: ["task_*"]`）。
2. **`dsh-task-manager/tools` 只 inject `tools`**：把 `taskManager` 也写进 `inject` 会让这一行在会话自己的 fiber 里永远等不到 host 服务、静默不注册；改成运行期惰性 `ctx.get('taskManager')`。

**没做**：定时触发器巡查。项目管理器手上有 `task_console_state`（每项目未关单数 + 触发器）做只读巡查面，但没有定时器；profile 里没有 `@deepseek-ai/dsh-tool-schedule`，装上之后加一行即可。

## 功能

- **新建任务对话框**：标题（输入内容后自动生成，也有「生成标题」按钮）、任务内容、任务情形（简单 / 复杂 / 长时运行；设置面板按情形选模型）、运行位置三选一：
  - 当前目录运行（目录输入带已有工作区下拉，可直接选工作区）
  - 创建 worktree 运行（在 git 仓库里新建分支 + worktree）
  - 选择已创建的 worktree 运行（下拉列出仓库现有 worktree）
  - 底部「创建 / 关闭」按钮，创建后回到任务列表（建单可带 `needsFinalReview` 需终审旗标，M4 GUI 提供勾选）
- **任务列表**：显示所有创建的任务 + 状态徽章（未开始 / 进行中 / 等待回复 / 发生问题 / 等待检查 / 已完成）+ 更新时间 + 所在目录
- **任务详情**（点开列表项）：任务标题、内容、任务状态（可下拉修改）、接手过此任务的对话（按会话工作目录是否等于任务目录自动匹配）、所在的 worktree（路径 + 分支）；footer「删除」经确认后删掉任务记录（不动会话与 worktree；进行中的任务先改状态再删）
- **设置面板**（列表头「设置」按钮）：勾选允许任务管理使用的模型（清单来自宿主 modelCatalog），给三种任务情形（简单 / 复杂 / 长时运行）各配一个模型；执行会话按卡片情形覆盖模型，没配就用宿主默认，白名单为空 = 不覆盖
- **测试文档**：按 Markdown 渲染（marked 解析 + DOMPurify 消毒）
- **答复直送**：卡片问题的答复直接送达执行会话（管理器只收副本、无需转发）；一键采纳推荐会注明「按推荐口径继续」

### 执行落点（2026-11-22）

- 卡片自带 worktree（new/existing-worktree 建单时已建好）直接用它执行，不再套一层新 worktree。
- cwd 卡仍走 patch-only 任务 worktree：先复用本项目已完成任务的干净 worktree（保留编译产物，从项目 HEAD 切新 `task/<id8>` 分支），脏树跳过、无候选才新建——工作区数量有界，不再每单疯长。
- 大控制台派单简报附「可用工作区（路径 — 用途关键词）」清单：用途取工作区 `.dsh/skills` 的 SKILL.md description，退回人工标题；过滤任务台自家座位与 /tmp、home 杂项。
- **已解耦（2026-11-26）**：任务台不再派单给 Super Agent，也不再读它的 Worker 状态。执行只走「卡片记着的执行会话，或新建一个」，对账器只按卡片证据（回报 / git 提交 / 工作区改动）判决。

## 编排（M1，Manager 任务编排 v1）

宿主半侧新增编排层：`taskManager` 服务（host 平面，供 M2 模型工具经 `ctx.get('taskManager')` 消费）+ `captains` 文档队长注册表 + 三条 HTTP 路由。会话形态遵循 ADR-0003：队长 = Manager 经 `ctx.subagents.startContinuable` 创建的 continuable 子会话，类别章程+任务简报走 per-child `persona`，工具面走 per-child `toolFilter`（deny 全部管理工具），全部 14 个工具行挂任务台预设。

### 状态映射表（R4，定死）

| 事件 | 任务状态 |
|---|---|
| 建单未派发 | `not-started` |
| 派发成功（assign） | `in-progress` |
| 队长回报（自报状态，6 词表内） | 队长所报状态 |
| 回报待核 | `waiting-check` |
| 需终审单收到 done 回报 | **钳制为 `waiting-check`**（数据层强制；用户经 set-status 显式终审后才 `done`） |
| Manager 打回（缺证据/不合格） | `problem` |
| 形式核验通过关单 | `done` |

### 数据契约（t4/t5/t6/t7 依赖，勿猜接口）

`tasks` 文档（任务数组；旧记录读时补默认、旧字段不丢）：

```jsonc
{
  "id": "uuid", "title": "…", "content": "…",
  "status": "not-started|in-progress|waiting-reply|problem|waiting-check|done",
  "runMode": "cwd|new-worktree|existing-worktree", "directory": "/abs/path",
  "worktreeBranch?": "branch", "conversations?": [{"id","shortId","cwd?","createdAt?","origin?"}],
  "category?": "队长类别（首次 assign 写入）",
  "captainSessionId?": "队长会话 id（与 captains 文档一致）",
  "dispatchRound": 0,          // 派发轮次，0=未派发，每次成功 assign +1
  "report?": { "text": "…", "at": 0, "evidence?": ["路径或引用", …] },  // 最近一次回报（覆盖式）
  "needsFinalReview": false,   // 需终审
  "lastNudgeAt?": 0,           // 最近催办时间
  "createdAt": 0, "updatedAt": 0
}
```

`captains` 文档（category → 记录，串行化事务写）：

```jsonc
{
  "<category>": {
    "charter": "类别章程全文（类别差异唯一载体，ADR-0002）",
    "sessionId?": "队长会话 id（首次建会话成功后写入，失败回滚）",
    "createdAt": 0,
    "lastDispatchAt?": 0
  }
}
```

`taskManager` 服务方法签名（错误统一抛 `OrchestratorError`，`code` ∈ TASK_NOT_FOUND / NOT_CAPTAIN / INVALID_STATUS / INVALID_INPUT / NOT_DISPATCHED / MANAGER_AGENT_REQUIRED / DELIVERY_UNAVAILABLE / CREATION_FAILED）：

```ts
assign(taskId, category, options?: { charter?, managerSessionId? }):
  Promise<{ taskId, category, captainSessionId, dispatchRound, created, charter }>
report(sessionId, taskId, status, text, evidence?): Promise<TaskRecord>   // 身份校验线（ADR-0003）
applyReportHuman(taskId, { status, text, evidence? }): Promise<TaskRecord> // GUI 手动补录（无身份语义）
listMine(sessionId): Promise<TaskRecord[]>
nudge(taskId, options?: { managerSessionId? }): Promise<{ taskId, lastNudgeAt }>
captains(): Promise<Array<CaptainRecord & { category, taskCount }>>
setCharter(category, charter): Promise<CaptainRecord & { category }>
create(input: { title?, content, directory?, needsFinalReview? }): Promise<TaskRecord>  // cwd 模式建单（M2）
setStatus(taskId, status): Promise<TaskRecord>   // 显式改状态，不受终审钳制（M2）
deleteTask(taskId): Promise<{ taskId: string }>   // 删任务记录（in-progress 拒绝 409；不动会话/worktree/git）
list(filter?: { category?, status? }): Promise<TaskRecord[]>  // updatedAt 降序（M2）
```

### 模型工具（M2，8 个，名字与 CAPTAIN_TOOL_FILTER 逐字绑定）

| 工具 | 面 | 语义 |
|---|---|---|
| `task_assign` | 管理 | 派发：新类别自动建队长（章程+简报走 persona），已有类别复用（轮次+1）；`exec.agent.id` 为派发父会话 |
| `task_create` | 管理 | 建单（cwd 模式；worktree 流程走 GUI /create） |
| `task_set_status` | 管理 | 显式改状态：形式核验关单（done）/打回（problem）通道，**不受终审钳制** |
| `task_list` | 管理 | 清单（category/status 过滤，最近更新在前，最多 50 条） |
| `task_nudge` | 管理 | 催办：向队长会话投递催办文本并记 lastNudgeAt |
| `task_claim` | 队长 | 领派发：列出 captainSessionId==本会话 的任务（工作队列） |
| `task_report` | 队长 | 回报：状态+正文+证据路径；身份线 `exec.agent.id == captainSessionId`（服务层强制） |
| `task_test_doc` | 队长 | 交回测试文档：进入待测试后把正式测试文档写回卡片（同一身份线） |

前 5 个名字即 `MANAGEMENT_TOOL_NAMES`（orchestrator.ts 导出），队长子会话的 per-child `toolFilter` 按名 deny；改名必须两处同步，否则 `tools.restrict()` 报 unknown name。工具定义经真实 `defineTool`（`@deepseek-ai/dsh-tools` devDependency）注册，参数校验由注册表强制。

注册点**只有**预设行（`dsh-task-manager/tools`）。host bundle 主入口不得注册这 8 个名字：bundle 的注册落在 tools 注册表的全局层，任何预设的会话都会继承，等于把管理工具发给所有会话（ADR-0004 禁止的双注册）。`tests/entry-split.test.ts` 固定这条边界——bundle `apply()` 后零工具注册、且根本不解析 `tools` 服务。

### 双入口挂载（ADR-0004）

| 入口 | 引用方式 | 提供 | 消费 |
|---|---|---|---|
| 主入口（host bundle） | profile bundle 行 `dsh-task-manager` | `taskManager` 服务 + `/plugins/dsh-task-manager/*` 路由 + 双 store 持久层 | host 平面服务 |
| 工具子路径 | 预设工具行 `dsh-task-manager/tools` | 向**调用方会话作用域**注册 7 个 `task_*` 工具（无服务、无路由） | `ctx.get('taskManager')` + `inject: ['tools']` |

预设行**不得**引用整包（会与 host bundle 碰撞：服务重复注册 + 路由重挂）；bundle 侧与预设侧**严禁**双注册同名工具。会话能否见到 `task_*` 工具取决于其预设是否挂 `dsh-task-manager/tools` 行。

派发语义：`assign` 新类别/无会话 → `startContinuable({provider:'spawn', label:'队长·<类别>', childId, request:{prompt, parent: managerAgent, persona: 章程+简报, toolFilter: {deny: [管理工具×5]}}, signal})`（managerSessionId 必填）；已有会话 → live 走 `Agent.followup`（唤醒）、不 live 走 `subagents.followup(managerAgent, …)` 冷恢复。`charter` 仅创建分支生效（persona 建会话时定型）。

### HTTP 路由（GUI 用，无身份语义）

| 路由 | 语义 |
|---|---|
| `GET /plugins/dsh-task-manager/captains` | 注册表快照（含 taskCount） |
| `PUT /plugins/dsh-task-manager/captains` | 章程编辑（upsert，可先于首派预写） |
| `POST /plugins/dsh-task-manager/assign` | 派发 `{taskId, category, charter?, managerSessionId?}` |
| `POST /plugins/dsh-task-manager/report` | 人类手动补录 `{taskId, status, text, evidence?}`（写最近回报；需终审钳制同服务层） |
| `POST /plugins/dsh-task-manager/start-execution` | 开工 `{taskId}`：SA Worker 或自建执行会话（情形模型覆盖） |
| `POST /plugins/dsh-task-manager/delete` | 删除 `{taskId}`：只删记录；in-progress 拒绝（409 TASK_IN_PROGRESS） |
| `GET/POST /plugins/dsh-task-manager/settings` | 设置面板：GET 回 `{settings, models}`（宿主 catalog）；POST 存 `{allowedModels, situationModels}`（规范化校验） |

## 安装

```sh
dsh plugin --profile web add link:/home/sx/projects/MyAI/dsh-extensions/plugins/dsh-task-manager
# 重启 web GUI 服务使 bundle 生效
systemctl --user restart dsh-web
# 浏览器刷新页面加载新的 client bundle
```

## 端到端测试工具

`tools/tm-e2e.ts` 对**运行中**的实例跑 create → list → set-status(done) → delete 全链路，任一步不符预期就非零退出；只碰自己建的卡，失败也会尽力删掉：

    node --experimental-strip-types tools/tm-e2e.ts http://127.0.0.1:3081
    # token 默认读 ~/.dsh-dev/.web-token；别的实例用 DSH_WEB_TOKEN=… 或 DSH_E2E_TOKEN_FILE=…

## 工作原理

| 部件 | 机制 |
|---|---|
| 宿主半侧 `src/index.ts` | 在 `webServer.register` 上注册 `/plugins/dsh-task-manager/*` 同源路由（`state` / `context` / `create` / `set-status` / `delete` / `captains` / `assign` / `report`）；全部数据落进 `~/.dsh/task-manager/task-manager.db`（Turso，可用 `config.stateDir` 覆盖） |
| 编排数据层 `src/records.ts` + `src/stores.ts` | TaskRecord 编排字段 + 旧记录迁移容忍；Turso 文档 store（`docs(kind, body)`，kind = tasks / captains / console / settings），各自串行化 `mutate` + 单事务读-改-写；首次打开把旧 `tasks.json`/`captains.json`/`console.json`/`settings.json` 一次性导入（`meta` 标记防重复），旧文件留在磁盘做迁移证据；`seats.json` 仍是纯 JSON（外部生成器直读） |
| 编排服务 `src/orchestrator.ts` | `taskManager` 服务（`ctx.provide('taskManager')`）：assign 创建/复用队长子会话（M0 结论 1/2 调用面）、report 身份校验（ADR-0003 强制线）、listMine、nudge、captains 读写；`OrchestratorError` 携稳定错误码 |
| 编排路由 `src/orchestration-routes.ts` | /captains、/assign、/report，错误码→HTTP 状态映射（404/403/400/409/502） |
| worktree 操作 | 直接调用 `git` CLI：`worktree list --porcelain` 枚举、`worktree add <path> -b <branch>` 创建；仓库根用 `git rev-parse --show-toplevel` 从「当前目录」（活跃会话 cwd → 首个 workspace → 进程 cwd）向上解析 |
| 「接手过此任务的对话」 | 读时派生：枚举 `ctx.sessions.list()`，匹配 `header.cwd` 等于（或位于）任务目录的会话 |
| 浏览器半侧 `src/client/index.tsx` | `sidebar.panellist` 侧栏入口 + `main` 主面板（`TaskView`：NewTaskDialog / TaskList / TaskDetail 三个 React 组件）；与宿主经同源 `fetch('/plugins/dsh-task-manager/...')` 通信 |
| 入口注册 | `ctx.slots.register({ name: 'sidebar.panellist', id, order, label, locale })` + `register({ name: 'main', key, locale })`；重复挂载用 `ctx.slots.entries(slot)` 探测已有注册（HMR 安全） |
| locale | 官方 `locale.register('dshTaskManager', {zh, en})` + `getLocale()` 跟随会话语言 |

## 开发

```sh
nub install
nub run typecheck && nub run build
```

## 出处

- **切换机制**（注册 `conversation.view` 视图 + 侧边栏按钮点击匹配 tab）沿用官方 `dsh-automation-client` 先例
- **Client↔Host 通信**沿用 `dsh-agent-teams` 的 `webServer.register('/plugins/...')` + 浏览器同源 fetch 模式
- 侧边栏 DOM 注入沿用本机 `dsh-sidebar-taskbar` / `dsh-aionui-panel` 的 `waitForElement` 先例（放置后窄观察，流式输出零 DOM 开销）