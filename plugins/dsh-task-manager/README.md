# dsh-task-manager (v0.9.0)

DSH Web GUI 统一任务台：**薄 TypeScript 边界负责 DSH Cordis 交互与界面渲染，全部业务逻辑运行在常驻 Rust 核心（`dsh-task-manager-core`，双向 NDJSON over stdio）**。

单插件统一替代：`dsh-sidebar-taskbar`（侧边栏实时状态栏）、`dsh-resume-sessions`（重启中断续跑）与 `dsh-super-agent`（外部触发与安全 worktree 隔离）。任务台维护**任务清单、项目编排图（功能目标圈 + 多验收圈）与模型路由/返工自动升级**；会话内步骤拆解与进度仍由官方 `@deepseek-ai/dsh-timeline` 独占管理，并只读同步进下方进度图表。

## 架构分层

```
DSH Host / Web (TypeScript)              dsh-task-manager-core (Rust)
  src/index.ts        -- RPC req/res ->  main.rs / rpc.rs   11 条 RPC 方法
  src/tools-entry.ts  -- tool.call   ->  tools.rs           7 个角色鉴权工具
  src/host-bridge.ts  <- host_req    --  orchestrator.rs    两层路由/重构/自动链式调度/模型升级/续跑
                                         graph.rs           纯 DAG 校验/级联暂停/软硬验收门禁
  src/client/         -- 12 HTTP API ->  http.rs            12 条 /plugins/... 路由
                                         store.rs           SQLite WAL STRICT (v2 + project_graphs)
```

## 6 个任务状态

`queued`（已派发）→ `running`（执行中）→ `waiting`（待回复）→ `paused`（已暂停，含级联阻塞下游）→ `done`（已完成，带未读绿点直至确认）｜ `failed`（失败，支持一键重试或打回升级返工）。

## 7 个 LLM 工具（Rust 角色过滤 + 硬鉴权）

| 工具 | 允许角色 | 说明 |
|---|---|---|
| `task_dispatch` | `global`, `general` | 路由给项目管理器并创建/复用卡片 |
| `task_create` | `project`, `general` | 在指定项目创建卡片（支持 `goalId`/`batch`/`dependsOn`/`model`） |
| `task_refactor` | `project`, `general` | 跨批次原子重构项目目标圈、验收圈、任务去重合并与插队重排 |
| `task_start` | `project`, `general` | 启动或唤醒全功能执行会话（`cwd` / 并发自动 `worktree`，零自动 merge） |
| `task_question` | `global`, `project`, `exec`, `general` | 向卡片挂问题与推荐答案（支持 `blocking: true` 级联暂停下游） |
| `task_report` | `exec`, `project`, `general` | 提交/追加多轮 Markdown 执行汇报（保留历史 `reports`；若会话直接答复未调本工具，正常 `turn/end` 也会兜底同步最新答复到面板） |
| `task_list` | 全部角色 | 查询任务清单、项目编排图、模型路由配置与管理器注册表 |

## 12 条 HTTP 路由（`/plugins/dsh-task-manager`）

- `GET /state`、`GET /context`
- `POST /dispatch`、`POST /tasks`、`POST /start`、`POST /answer`、`POST /status`
- `POST /graph/action`（定稿/取消定稿、暂停/恢复、启动目标、验收/打回升级返工、请求重构）
- `GET|PUT /routing`（管理器推荐模型、AI 自动选模开关、返工升级阶梯与实时模型目录）
- `GET|PUT /sidebar-done`、`POST /trigger`、`POST /reconcile`

## 构建与测试

```bash
cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml
nub run typecheck
nub run test
nub run build
```
