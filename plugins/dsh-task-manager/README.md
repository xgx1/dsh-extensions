# dsh-task-manager

DSH Web GUI 任务管理器。**业务逻辑全在 Rust**（一个常驻子进程），TypeScript 只剩 DSH 边界（会话、智能体、工作区、路由、工具注册）。

点击侧边栏图标行里的 **任务管理 / Task Commander** 入口（与「插件」「自动化任务」同一层级），主区域打开面板：新建任务对话框 → 任务列表 → 任务详情。

## 架构：Rust 核心 + 薄 TS 边界

```
DSH 进程 (Node)                          dsh-task-manager-core (Rust)
  src/index.ts        ── req/res ──►      main.rs        路由 http.handle
  src/tools.ts        ── tool.call ─►     tools_api.rs   14 个任务工具
  src/tools-entry.ts                       http_router.rs 18 条 /plugins/... 路由
  src/core.ts         ◄─ host_req ──      orchestrator.rs 编排状态机 + 终审钳制
  src/host-bridge.ts  ── host_res ─►      orch_exec.rs    worktree 分配 / reconcile
                                          store.rs        SQLite (WAL, STRICT)
```

协议是**双向 NDJSON over stdio**，一个 JSON 对象一行：

```
node -> rust   {"type":"req","id":N,"method":"...","params":{...}}
rust -> node   {"type":"res","id":N,"result":{...}}        // 或 error:{code,message,status}
rust -> node   {"type":"host_req","id":N,"method":"...","params":{...}}   // DSH 回调
node -> rust   {"type":"host_res","id":N,"result":{...}}   // 或 error
```

TS 侧提供的方法只有四个：`tool.specs`、`tool.call`、`http.handle`、`http.routes`（外加 `engine.ping`）。

### 为什么不用 napi-rs

零 Node 原生 ABI 耦合：换 Node 大版本、DSH 热重载、进程被杀，都不需要重编译原生模块；核心进程在 stdin EOF 时 `wal_checkpoint(TRUNCATE)` 再退出，WAL 不会留下需要人工修复的半截日志。

进程按**租约**共享（`leaseCore`）：宿主 bundle 与每个预设行的 `task-manager/tools` 行共用同一个子进程，最后一个租约释放才关停。回调面先到先得，宿主 bundle 随时可接管（它活得比任何会话作用域久）。实测一个 web profile 的全部会话只跑一个核心进程；多个 DSH home 指向同一状态目录时，SQLite 的 WAL + `BEGIN IMMEDIATE` 仍然保证写入串行。

## 二进制与状态目录

| 项 | 解析顺序 |
|---|---|
| 核心二进制 | `DSH_TASK_MANAGER_CORE_BIN` → `<plugin>/rust/target/release/dsh-task-manager-core` → `.../target/debug/...` → `PATH` |
| 状态目录 | `DSH_TASK_MANAGER_STATE_DIR` → `$DSH_HOME/task-manager` → `$HOME/.dsh/task-manager` |

构建：`cd rust && cargo build --release`（产物约 8 MB，静态链接 SQLite）。

## 能力面（都在 Rust 里）

| 模块 | 负责 |
|---|---|
| `orchestrator.rs` | 建卡/删卡/改状态、回复、nudge、队长派发、两层管理器（大管理器 + 项目管理器）、托管视图、终审钳制、`MARK` 身份校验 |
| `orch_exec.rs` | 执行会话开工（worktree 分配与复用、预设回落、情形→模型覆盖、先投递后落盘）、`reconcile` 单飞对账 |
| `git.rs` | `worktree list/add`、分支名校验（`git check-ref-format`）、合并与冲突回滚、脏树/领先提交探测、防御性 `git init` |
| `workspaces.rs` | `/context` 的 cwd/仓库/worktree 解析、工作区清单（含 `.dsh/skills` 关键词，读前 2 KB 严格解析 frontmatter） |
| `render.rs` | 全部简报/答复/报告文本 + **消毒 HTML** 渲染（白名单标签、纯转义、外链 `rel=noopener`、图片降级为 `[alt]`） |
| `managed.rs` | `session_manager` 快照 → 卡片视图（问题取最近一条、状态叠加后重排） |
| `store.rs` | SQLite 文档存储（`docs(kind, body)` + `meta`）、旧 JSON 幂等导入、WAL checkpoint |
| `rpc.rs` | 双向 NDJSON-RPC 复用器（16 MiB 行长上限、120 s 回调超时、并发交错不串包、畸形行不崩） |
| `tools_api.rs` | 14 个 `task_*` 工具的 schema/校验/执行/文案 |
| `http_router.rs` | 18 条 `/plugins/dsh-task-manager/*` 路由，状态码与响应体在 Rust 定型 |

## 工具（14 个，名字与 `CAPTAIN_TOOL_FILTER` 逐字绑定）

管理面（11，队长的 per-child `toolFilter` 按名 deny）：`task_console_state`、`task_dispatch_project`、`task_project_sources`、`task_question`、`task_next_step`、`task_start_execution`、`task_assign`、`task_create`、`task_set_status`、`task_list`、`task_nudge`。

执行面（3）：`task_claim`（领自己的派发队列）、`task_report`（身份校验的回报）、`task_test_doc`（交回测试文档）。

注册点**只有**预设行 `dsh-task-manager/tools`；host bundle 主入口不得注册这些名字（会落进全局层，任何预设的会话都继承——ADR-0004 禁止的双注册）。`tests/` 与 Rust 侧都固定这条边界。

## HTTP 路由（18 条，GUI 用，无身份语义）

`context`(GET)、`state`(GET)、`console`(GET)、`dispatch`(POST)、`answer`(POST)、`start-execution`(POST)、`create`(POST)、`set-status`(POST)、`delete`(POST)、`settings`(GET/POST)、`reconcile`(**POST** — GET 是 405，读操作不许写库)、`managed`(GET)、`managed-reply`(POST)、`managed-report`(GET，`Accept: text/html` 给 HTML)、`captains`(GET/PUT)、`assign`(POST)、`reply`(POST)、`report`(GET/POST)。

错误体统一 `{error, code}`，`code` → HTTP 状态：TASK_NOT_FOUND 404、NOT_CAPTAIN 403、INVALID_STATUS/INVALID_INPUT 400、NOT_DISPATCHED/MANAGER_AGENT_REQUIRED/DELIVERY_UNAVAILABLE/TASK_IN_PROGRESS 409、CREATION_FAILED 502。

## 测试

```sh
npm run check        # rust:test（83 项）+ typecheck + vitest（67 项），一条命令全绿才提交
npm run rust:clippy  # -D warnings
npm run rust:build   # release 二进制（插件启动前必须有）
node --experimental-strip-types tools/tm-e2e.ts http://127.0.0.1:3081   # 运行中实例的端到端
```

| 面 | 覆盖 |
|---|---|
| Rust 83 项 | 存储迁移/WAL、git worktree 与冲突、工作区解析、消毒 HTML、托管视图、RPC 协议、编排状态机（含并发单飞、终审钳制、身份校验、worktree 分配） |
| TS 67 项 | stdio 客户端失败模式、14 个 host 回调映射、进程级租约、工具注册与 `defineTool` 验收、宿主入口路由/转发/定时器、client 组件 |
| e2e | 真实例 create → list → set-status(done) → delete |

真实二进制的 stdio 集成测试（`tests/core-integration.test.ts`）会在没构建核心时自动跳过，所以先用 `rust:build`。

`tools/tm-e2e.ts` 只碰自己建的卡，失败也会尽力删掉；token 默认读 `~/.dsh-dev/.web-token`。

## 安装

生产切换的完整清单（含回滚与合并前必读）见 [docs/production-cutover.md](docs/production-cutover.md)。

```sh
dsh plugin --profile web add link:/home/sx/projects/MyAI/dsh-extensions/plugins/dsh-task-manager
cd rust && cargo build --release      # 二进制必须存在，否则插件报 CORE_MISSING 并提示路径
systemctl --user restart dsh-web
```
