# dsh-sidebar-taskbar

DSH Web GUI 侧边栏会话任务栏（纯 profile-bundle 覆盖层，**零官方源码修改**）：

- 工作区上方新增任务栏，三组任务：
  - **等待回复**：会话名 + 🟡 琥珀点，点击跳转
  - **运行中**：会话名 + 🔴 红点，点击跳转
  - **运行结束**：会话名 + 🟢 绿点，点击跳转到该会话；**另有 ✕ 关闭按钮，只有点它才从任务栏消失**
- 过滤任务台专用会话（`task-console-global`、`task-console-project`、`task-exec`）与其子会话，不依赖任务台插件。
- 状态实时变化（运行中→结束自动移动分组）；侧边栏折叠为窄条时任务栏自动隐藏
- **只列主会话，子 agent 与分叉会话都归到根会话一行**：子 agent 判定用官方同一个 `origin === 'subagent'` 标记（与工作区浏览器的过滤条件一致）；带 `parentId` 的 fork 子会话也沿 `parentId` 归并到根会话。**主会话本轮结束但子 agent 还在跑时，这一行留在「运行中」**——派出去的子 agent 是这一轮还没做完的活（见「子 agent 与分叉会话」）
- **还有后台任务没结束时也算「运行中」**：一轮的 `running` 落了，但它启动的后台任务（`run_in_background` 等）还没结束（`running` / `stopping`）时，这一行留在「运行中」，不会被放进「运行结束」（见「后台任务」）
- 数据复用官方两个只读源：`sessions.list`（标题、父子链接与更新顺序）与 `uiSession.sessionStatus`（`running` / `pendingInteraction` / `completionUnread`）。「运行结束」组另有一份自己的确认态（宿主侧 Rust 侧车 + SQLite，见「持久化」）：官方 `completionUnread` 对「正看着的那个会话」是抑制的（跑完不升旗标），光靠它在主视图里跑完的会话永远进不了这一组

## 安装

```sh
dsh plugin --profile web add link:/home/sx/projects/MyAI/dsh-extensions/plugins/dsh-sidebar-taskbar
systemctl --user restart dsh-web
```

## 工作原理

| 部件 | 机制 |
|---|---|
| `src/client/mount.tsx` | 等待官方 `[data-slot="sidebar.workspaces"]` 容器（MutationObserver），在它之前插入任务栏锚点并 `createRoot` 挂载（aionui-panel 同款 DOM 挂载先例） |
| `src/client/TaskBar.tsx` | `useSyncExternalStore` 订阅官方 sessions 快照与统一 UI 状态快照；三组分类渲染；点击 `uiWorkspace.openSession(id)` 跳转；ResizeObserver 检测侧边栏折叠（宽度 < 100px 隐藏）。每个行按钮与关闭按钮都带 `data-session-id`（同名会话也能按 id 区分），行 `title` 用完整标题 |
| `src/client/tasks.ts` | 纯函数分类：`runningRoots` 沿 `parentId` 把「自己或任一后代在跑」的根会话算作运行中；`waitingRoots` 把 `pendingInteraction` 非空或摘要 `userQuestions.active` 非空（未答的 cards 提问）的会话（含 subagent 后代；分叉会话只归自己）算作等待回复；等待回复优先于运行中，运行中优先于绿色结束态；结束组按 `updatedAt` 最新在前，运行/等待组最旧在前；`origin === 'subagent'` 与带 `parentId` 的分叉子会话都不单列，状态归到根会话 |
| `src/client/jobActivity.ts` | 轮询宿主 `/plugins/dsh-sidebar-taskbar/jobs`（有订阅者且页面可见时每 1.5s，`shortcut:` 要即时更新就换事件流），把「还有未结束后台任务」的会话集合喂给分类与确认态 |
| `src/client/dismissals.ts` | 「运行结束」组的确认态：官方 `completionUnread` 上升**或**会话的 `running` 由真变假（本浏览器见过它运行）时入列、点 ✕ 出列，另在会话重新运行或离开列表时出列；子树还在跑时（`runningRoots`）暂不入列。持久化走宿主路由（`GET` / `PUT` 同一路径） |
| `src/index.ts` | 宿主侧薄胶水：注册 `/plugins/dsh-sidebar-taskbar/done` 路由（按 512 KiB 上限读原始 body 并透传给 `store.handleHttp()`）与 `/plugins/dsh-sidebar-taskbar/jobs` 路由（订阅 `ctx.jobs.events` 的 `{ owners: 'all' }`，维护「有 `running`/`stopping` 后台任务」的会话 id 集合，无 `jobs` 服务时返回空表），以及管理 Cordis 释放周期与 500 脱敏日志 |
| `src/store.ts` | 侧车客户端：spawn `rust/target/release/dsh-sidebar-taskbar-core`，暴露 `handleHttp` / `read` / `write` / `close`，按行发 JSON、按行收答复（并发请求按发送顺序配对），进程死了下次请求自动重启 |
| `rust/` | 侧车本体（Rust crate `dsh-sidebar-taskbar-core`）：NDJSON over stdio + `http.rs`（HTTP 方法分发、Content-Type / 体积 / JSON / 会话 ID 校验与 trim+去重）+ rusqlite(bundled) 管 `<DSH_HOME>/taskbar.db` 的 `done` 表，每次写入单事务整表替换 |

### 状态语义

`uiSession.sessionStatus` 是官方对三个独立 UI 事实的统一快照，本插件沿用其语义，不自造判定：

| 分组 | 判定字段 | 含义 |
|---|---|---|
| 🟡 等待回复 | `pendingInteraction !== undefined`，或 `sessions.list` 摘要里 `userQuestions.active` 非空 | 该会话有最高优先级的待用户交互请求，或有未回答的 `ask_user_question` 卡片（cards 模式不阻塞、直接返回 pending，不再产生 `pendingInteraction`） |
| 🔴 运行中 | `running === true` | 最近一次已知的运行状态为运行 |
| 🟢 运行结束 | `completionUnread` 上升，或 `running` 下降 | 透传官方字段之外的入列判定由本插件的确认态做（见下节） |

三者的优先级即上表顺序：欠回答的会话必须先看到。

### 子 agent 与分叉会话

任务栏只列人类直接对话的主会话。`SessionSummary.origin === 'subagent'` 是官方唯一的耐久标记（工作区浏览器也用它过滤），本插件沿用同一判定，不自造：子 agent 的运行中/等待回复/已结束都归到父会话那一行，父会话才是人要处理的那一行。带 `parentId` 的分叉（fork / side）子会话也沿 `parentId` 链归并到根会话，根会话只占一行；同名的一串分叉会话不再各自列一行。父会话已不在列表里的孤儿分叉仍以自己为根显示一行（与官方 `flattenLineage` 的「孤儿退化为根」一致）；孤儿 subagent 不列。

**分叉会话的未答问题不上送根会话**：分叉是另一段对话（官方工作区列表也把它当成独立会话），它的未答 `ask_user_question` 卡片或 `pendingInteraction` 只算它自己（`waitingRoots` 用 `conversationRootOf`，只沿 subagent 链向上），不会让根会话那一行一直挂在「等待回复」。否则根会话的问题都答完了，历史分叉里的旧未答卡仍把根行钉在等待组。

**子 agent / 分叉还在跑时，父会话留在「运行中」**：父会话派子 agent 的那一轮，工具调用一返回父会话的 `running` 就变假，可子 agent 还在干活——那一轮对用户没结束。所以 `runningRoots`（`tasks.ts`）沿 `parentId` 向上归并：自己 `running` 为真、或**任一 subagent / 分叉后代**在跑，根会话就算运行中；结束组也要等这棵子树都静下来才入列（否则「主会话已结束」会先冒出来，再被子树拉回运行中）。等待回复只沿 subagent 链向上（见上）：subagent 后代挂着未答问题卡，根会话也算等待回复；分叉的不算。只看运行、不看等待：等待回复的子 agent 是它自己的待办，不是父会话在跑。子会话的实时 `running` 优先于行上的 `running` 标志（官方 ui-subagent 的目录也是这么判的），子行在 `byId` 而不在 `ids` 时也照样算数。

结束组的本地确认态同样跳过子 agent 与分叉子会话：既不会把它们的完成写入 `shown`，规则上线前已记录的旧条目也会在下次快照时被清掉，不会留到用户去点 ✕。

### 后台任务

「运行中」不只看官方 `running`（Agent 正在跑一轮）：会话名下还有没结束的后台任务（`JobView.status` 为 `running` 或 `stopping`）也算运行中，即使这一轮已经结束。子 agent / 分叉会话的后台任务同样沿 `parentId` 归到根会话行。结束组也要等后台任务都结束才入列；后台任务还在跑时这一行不会落进「运行结束」。无主（`owner` 缺省）的任务不属于任何会话，不计入。

### 结束组的确认语义

「运行结束」是通知，不是实时状态，所以它由本地确认态（`dismissals.ts`）驱动，而不是直接读官方旗标：

- **入列**：两种完成信号任一即可——① 官方 `completionUnread` 由假变真（含页面刚加载时就已经为真的情况，即「在别处跑完」）；② 会话 `running` 由真变假且本浏览器见过它运行（即「就在主视图里跑完」）。②是必需的：官方对正看着的那个会话抑制 `completionUnread`，只看①的话，你在主视图里等的这一轮永远进不了结束组。
- **列表未到位时不动**：`sessions.list` 的 `phase` 还是 `pending` 时（刷新后正在拉列表）不折叠、不回写，否则那份空快照会把宿主里已存的结束行覆盖成空，「关掉的保持关着」与「没关的刷新后还在」都会失真。
- **不出列**：官方旗标由真变假——那是用户在点行跳转、官方就此「已读」，行必须活过这一下。
- **出列**：点该行的 ✕；会话重新开始运行（移入「运行中」组）；会话从列表消失。
- 关闭态由宿主持久化，刷新页面、换浏览器、重启 dsh-web 后依然关着；同一会话再次结束会重新入列。
- 「运行中」「等待回复」两组没有 ✕：它们是实时状态，关掉下一秒就会因状态未变而重现。

### 持久化（宿主侧 Rust 侧车 + SQLite）

确认态不放浏览器 localStorage，也不在 Node 里开数据库：宿主侧 spawn 一个 Rust 侧车（`rust/`，`dsh-sidebar-taskbar-core`），数据库文件仍是 `<DSH_HOME>/taskbar.db`、表仍是 `done`（与 0.5 的 Turso 版逐字同布局，老库直接可读），由 rusqlite 读写。

- 页面加载时先 `GET` 拿到上一次的集合；拿到之前不折叠、也不回写——否则空集合会把库里已有的状态覆盖成空。
- 之后集合每次变化都 `PUT` 整份状态；侧车在一个 `BEGIN IMMEDIATE` 事务里整表替换，库里不会留下条目不认识的会话行。
- 宿主路由没起来（例如插件更新后没重启 dsh-web）时，任务栏仍按官方快照分类显示，只是记不住已关掉的行。
- 协议（stdin 一行一个请求，stdout 一行一个答复）：`{"cmd":"http","method":…,"contentType":…,"body":…,"bodyTooLarge":…}` → `{"ok":true,"status":…,"headers":[[k,v],…],"body":…}`（负责 GET/PUT 分发、405/413/415/400 校验与 trim+去重）；`{"cmd":"read"}` → `{"ok":true,"shown":[…],"unread":[…]}`；`{"cmd":"write","shown":[…],"unread":[…]}` → `{"ok":true}`；`{"cmd":"close"}` → `{"ok":true}` 后退出 0；坏行/未知命令 → `{"ok":false,"error":…}` 且进程不退出。
- 副作用：数据库目录与文件由侧车自己建（目录 `0700`），WAL 会留下 `taskbar.db-wal` / `taskbar.db-shm` 旁文件，属正常。

```sh
cargo build --release --manifest-path rust/Cargo.toml   # nub run build 已包含这一步
cargo test --manifest-path rust/Cargo.toml              # 侧车单测（不开进程）
```

## 变更记录

- **0.6.5** — 后台任务未结束也算「运行中」：宿主 `/plugins/dsh-sidebar-taskbar/jobs` 路由订阅 `ctx.jobs.events`（`{ owners: 'all' }`）维护有 `running`/`stopping` 后台任务的会话集合，浏览器半新增 `jobActivity.ts` 轮询这个路由（每 1.5s，可订阅且页面可见时），`runningRoots` / `classifyTasks` / `reduceDone` / `recordRunning` 多收一个忙碌会话集合：有未结束后台任务的根会话（含子 agent / 分叉后代）算运行中，结束组等它结束才入列。补 `tests/jobActivity.spec.ts`、`tests/jobs-route.spec.ts` 与 `tests/tasks.spec.ts` 后台任务用例。**升级后要重启 dsh-web**。
- **0.6.4** — 分叉会话的未答问题不再上送根会话行：根会话的问题答完后，历史分叉（fork）里残留的未答卡片仍会把合并后的根行钉在「等待回复」（根会话自己 `userQuestions.active` 已空、投影已 settled，可等待组照样显示）。现在 `waitingRoots` 改用 `conversationRootOf`（只沿 subagent 链向上归并），`runningRoots` 仍沿完整 `parentId` 链归并。补 `tests/tasks.spec.ts` 分叉未答卡不落根行、分叉自己的等待只算自己两条用例。
- **0.6.3** — 分叉（fork）子会话归并到根会话一行：`tasks.ts` 的 `rootOf` 现在沿 `parentId` 归并所有分支（subagent、fork、side），`isTaskbarRoot(list, session)` 只让根会话占行；父会话不在列表里的孤儿分叉仍以自己为根显示（与官方 `flattenLineage` 一致）。子会话的 running / 等待回复（`pendingInteraction` 或 `userQuestions.active`）/ 完成宣布都归到根会话行，8 个同名分叉不再各自占一行。`dismissals.ts` 的根判定同步改为 `isTaskbarRoot(list, summary)`。补 `tests/tasks.spec.ts` 分叉归并用例。
- **0.6.2** — 等待回复补认 cards 模式的未答提问：`ask_user_question` 的 cards 模式默认不等待、立即返回 pending，不再有 `pendingInteraction`，于是提问后会话直接落进「运行结束」。现在 `waitingRoots` 同时把 `sessions.list` 摘要里 `userQuestions.active` 非空的会话（含子 agent 后代）算作等待回复，并先于运行中/运行结束；回答后投影把该调用移入 `settled`，自动离开等待组。新增 `@deepseek-ai/dsh-user-questions` 类型依赖（仅取 projection 视图类型）。补 `tests/tasks.spec.ts` 分类与 `reduceDone` 用例。
- **0.6.1** — 任务栏行带会话标识：每个行按钮与其 ✕ 按钮加 `data-session-id="<会话 id>"`（行上仍有 `data-taskbar-row` 空值标记）。此前行上只有 `title`（如实的会话标题），同名会话（例如两个都叫「启用智能体团队持续运行」）在 DOM 上无法区分，只能靠所属分组猜；现在可按下发 id 精确断言/定位。`title` 仍用完整标题（宿主标题本身就有字节上限，不额外截断）。补 `tests/taskbar-render.spec.tsx`（4 项渲染断言）并把 `Group` 导出以便测试直接钉住行标记。
- **0.6.0** — ① 子 agent 是本轮没做完的活：主会话 `running` 变假但还有 subagent 在跑时，这一行留在「运行中」，且结束组要等整棵子树静下来才入列（`tasks.ts` 新增 `runningRoots`，沿 `parentId` 归并到根会话）。只看运行不看等待，子会话实时状态优先于行上的标志。② 宿主持久化改 Rust：新增 `rust/` 侧车（`dsh-sidebar-taskbar-core`，rusqlite bundled + NDJSON over stdio），`src/store.ts` 变成侧车客户端，去掉 `@tursodatabase/database` 依赖；表结构与库文件路径不变，老 `taskbar.db` 直接可读。**升级后要重启 dsh-web**，并且先 `cargo build --release`（`nub run build` 已含）。

- **0.5.1** — 修复「在主视图里跑完的会话不进入运行结束组」，并修复刷新页面会把结束组抹掉。根因：官方 `completionUnread` 对可见且聚焦的主视图会话是抑制的（`ui-session-status` 的 `publishStatus` 里 `id !== viewing` 才升旗标），而旧实现只认旗标上升，于是你盯着跑的那一轮结束后绿组一直是空的。现在入列信号改为「`completionUnread` 上升 **或** `running` 由真变假（本浏览器见过它运行）」；其余三条出列规则（点 ✕、重新运行、离开列表）不变。浏览器半在内存里记住「见过运行」的会话（不持久化：页面关着时错过的完成仍靠官方旗标），`DoneState.unread` 的字段名与库表不变，语义从「旗标已升过」变成「本轮完成已宣布」。同版修掉一个连带 bug：`sessions.list.phase` 还是 `pending`（刷新后刚到、列表还没回来）时不再折叠，否则空快照会立刻把宿主里已存的结束行覆盖成空——刷新之后结束组整组消失。
- **0.5.0** — 「运行结束」的确认态从 localStorage 迁到宿主侧 Turso（`<DSH_HOME>/taskbar.db`）：新增宿主半（`src/index.ts` 路由 + `src/store.ts` 存储）与依赖 `@tursodatabase/database`，浏览器半改为 `GET`/`PUT` 同一路径。刷新页面、换浏览器、重启 dsh-web 之后结束组仍是上次关到的样子；关掉的行只有点 ✕、会话重新运行、或会话离开列表才会消失。**升级后要重启 dsh-web**（宿主半在启动时加载），只重建客户端 bundle 是不够的。
- **0.4.1** — 适配 dsh 0.2.2-rc：`uiSession.sessionStatus` 从 ui-session 的普通字段变成独立 Cordis 子服务（由 `@deepseek-ai/dsh-client-ui-session-status` 提供），未在 `inject` 里声明就读取会抛 `cannot get property "uiSession.sessionStatus" without inject`。注入表补上 `uiSession.sessionStatus`，类型改从 `@deepseek-ai/dsh-client-ui-session-status` 取，`apply` 直接用 `ctx.uiSession.sessionStatus`（不再结构体强转）。
- **0.4.0** — 忽略子 agent 会话。三组分类与结束组确认态都按官方 `origin === 'subagent'` 过滤，子 agent 的运行/等待/结束状态归到父会话行；旧确认态里已记录的子 agent 条目会被清掉。带 `parentId` 的非 subagent 会话（如 fork）不受影响。
- **0.3.0** — 「运行结束」组改为手动关闭。原来该组直接读官方 `completionUnread`，点一下行（跳转到会话）官方就清除旗标、行随之消失；现在结束组由本地确认态驱动，点行只跳转、行仍在，只有点该行的 ✕ 才移除，关闭态刷新后依然有效。
- **0.2.0** — 修复任务栏整体不可见。DSH 升级后旧实现读取的三个面已失效：`sessions.open` 移出 Session face（跳转改走 `uiWorkspace.openSession`），`SessionSummary.completed` 字段已删除，`uiSession.pendingInteractions` 已并入统一的 `uiSession.sessionStatus`。旧代码在 `getSnapshot()` 上调用 `undefined`，React 根渲染即抛错，任务栏锚点在 DOM 中但永远为空。
- 0.1.0 — 初版。

## 开发

```sh
nub install
nub run typecheck && nub run test && nub run build
```

## 出处

状态语义来自官方 `@deepseek-ai/dsh-client-ui-session-status`（`SessionStatus` / `SessionStatusSnapshot`，Cordis 服务 `uiSession.sessionStatus`），跳转 API 来自 `@deepseek-ai/dsh-client-ui-workspace`（`UiWorkspace.openSession`），标题与顺序来自 `@deepseek-ai/dsh-api-session-controller` 的 `sessions.list`；DOM 挂载模式沿用本机已装 `dsh-aionui-panel` 的 `waitForElement + createRoot` 先例；构建产物形态为 `__ModuleLoader__` + platform-module external（同 `dsh-task-manager`）。
