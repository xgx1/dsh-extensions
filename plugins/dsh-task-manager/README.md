# dsh-task-manager (v0.9.0)

DSH Web GUI 统一任务台：**薄 TypeScript 边界负责 DSH Cordis 交互与界面渲染，全部业务逻辑运行在常驻 Rust 核心（`dsh-task-manager-core`，双向 NDJSON over stdio）**。

单插件统一替代：`dsh-sidebar-taskbar`（侧边栏实时状态栏）、`dsh-resume-sessions`（重启中断续跑）与 `dsh-super-agent`（外部触发与安全 worktree 隔离）。任务台维护**任务清单、项目编排图（功能目标圈 + 多验收圈）与模型路由/返工自动升级**；会话内步骤拆解与进度仍由官方 `@deepseek-ai/dsh-timeline` 独占管理，并只读同步进下方进度图表。

## 架构分层

```
DSH Host / Web (TypeScript)              dsh-task-manager-core (Rust)
  src/index.ts        -- RPC req/res ->  main.rs / rpc.rs   12 条 RPC 方法
  src/tools-entry.ts  -- tool.call   ->  tools.rs           8 个角色鉴权工具
  src/host-bridge.ts  <- host_req    --  orchestrator.rs    两层路由/重构/自动链式调度/模型升级/续跑
                                         graph.rs           纯 DAG 校验/级联暂停/软硬验收门禁
  src/client/         -- HTTP API     ->  http.rs            13 条 Rust 路由 + 2 条 TS 附件流式路由
                                         store.rs           SQLite WAL STRICT (v2 + project_graphs)
```

## 6 个任务状态

`queued`（已派发）→ `running`（执行中）→ `waiting`（待回复）→ `paused`（已暂停，含级联阻塞下游）→ `done`（已完成，带未读绿点直至确认）｜ `failed`（失败，支持一键重试或打回升级返工）。

## 8 个 LLM 工具（Rust 角色过滤 + 硬鉴权，ADR-0018 三会话闭环）

| 工具 | 允许角色 | 说明 |
|---|---|---|
| `task_dispatch` | `global`, `general` | 路由给项目管理器并创建/复用卡片 |
| `task_create` | `project`, `general` | 在指定项目创建卡片（支持 `goalId`/`batch`/`dependsOn`/`model`） |
| `task_refactor` | `project`, `general` | 跨批次原子重构项目目标圈、验收圈、任务去重合并与插队重排 |
| `task_start` | `project`, `general` | 启动或唤醒全功能执行会话（`cwd` / 并发自动 `worktree`，零自动 merge） |
| `task_question` | `global`, `project`, `exec`, `general` | 向卡片挂问题与推荐答案（支持 `blocking: true` 级联暂停下游） |
| `task_report` | `exec`, `project`, `general` | 开发提交执行汇报（自动交由更高一档模型的独立测试会话）；测试会话传 `verdict: "pass" \| "reject"` 放行下游或打回开发（内环上限 3 轮） |
| `task_acceptance_submit` | `exec`, `project`, `general` | 验收圈独立验收会话提交逐模块冒烟裁决：`pass` 硬校验必填人工测试文档（`launch` 启动命令 / `deviceNotes` 设备说明 / `features` 功能点清单 / `changedFiles` / `notDone`）并直通人工验收面板，`reject` 打回测试会话补复现用例再返工开发（外环上限 2 轮） |
| `task_list` | 全部角色 | 查询任务清单、项目编排图、模型路由配置与管理器注册表 |

## HTTP 路由（`/plugins/dsh-task-manager`，33 条）

- `GET /state`、`GET /context`
- `POST /dispatch`、`POST /tasks`、`POST /start`、`POST /answer`、`POST /status`
- `POST /graph/action`（定稿/取消定稿、暂停/恢复、启动目标、验收/打回升级返工、请求重构）
- `GET|PUT /routing`（管理器推荐模型、AI 自动选模开关、返工升级阶梯与实时模型目录）
- `GET|PUT /sidebar-done`、`POST /trigger`、`POST /reconcile`
- 主动提醒：`GET /alerts`、`POST /alerts/ack`、`POST /alerts/ack-all`、`POST /alerts/snooze`、`GET|PUT /alerts/config`、`POST /alerts/wait-on`、`POST /device-status`

## 卡住任务主动提醒（Alerts）

核心在 `rust/src/alerts.rs`（纯派生 + 去重/节流计划）、`rust/src/notifier.rs`（通道 + 命令白名单/超时/环境钉死）、`rust/src/device_probe.rs`（只读 TCP 探针），持久层为 SQLite `alert_state` / `alert_device_status` 两张表与 `meta['notify_config']`。

- **派生即真**：每次 `GET /state`/`GET /alerts` 与 `reconcile` 都从当前 tasks/graphs/决策/设备探针重新派生活动提醒；`alert_state` 只存已读/投递次数/节流历史，重启与重放幂等。
- **12 类覆盖**：验收圈待人工（用 `is_goal_ready_for_gate` 逐目标判，accepted 残留不误报）、验收圈 Blocked/外环熔断、阻塞/非阻塞 `task_question`、未提交正式裁决（no_verdict）、自动暂停（`pauseSource` 用户暂停永不提醒，legacy 行按原因特征保守识别）、失败、重试上限（retry_cap）、`needsReview`/异常汇报状态、普通 done 未确认汇总（info）、依赖阻塞按「项目×根因」聚合（`dep-root`，绝不逐下游刷屏）、`waitOn` 设备/头显离线（grace 默认 5 分钟，`POST /device-status` 推送优先于探针）、自动决策摘要（info）。
- **稳定 key**：内容变化即新 key（新 question id、验收轮次/`manualGuide.updatedAt`、pause 原因 hash、report.at）；条件消失自动写 `resolvedAt`。
- **通道分档**：GUI `AlertCenter`（持久列表、知道了/全部已读/稍后 30 分）+ 侧栏未读角标；`pstool-desktop --notice` 非抢焦点浮窗（仅 attention/urgent，单飞、8s 自退）；`notify-send -a dsh-task-manager -u critical -p` 存档（DND 下仍进通知历史与 waybar 计数）；可选 `canberra-gtk-play` 声音（默认关，仅 urgent 且非静默时段且 DND 关）。
- **不抢焦点**：浮窗显式钉生产桌面环境（`WAYLAND_DISPLAY=wayland-1`、活着的 `niri.wayland-1.<pid>.sock`，剔除 `AGENT_DESKTOP*`），绝不调用 `niri msg action focus-window`、不切 workspace、不移动指针。
- **稍后提醒**：点「稍后 30 分」立即在该条显示「已稍后，N 分钟后提醒」徽章、按钮变为不可点的「已推迟提醒」，未读角标与汇总即时减一（`snoozedUntil` 与 `nextRemindAt` 同步延后 30 分钟，期间不发任何 OS 提醒，到期自动恢复计数与提醒）。
- **去重限频**：10s 聚合窗、浮窗全局最小间隔 30s/每小时最多 4 个、同项目最多 1 条未已读 urgent 桌面提醒、同 key 重复提醒最多 3 次（urgent +30m/+120m，attention +120m/+240m）、已读抑制后续提醒；`NotifyConfig` 全部阈值与开关可通过 `GET|PUT /alerts/config` 调整（配置损坏回落默认并写 stderr 日志）。
- **失败降级**：`pstool-desktop` 缺失/无生产桌面 socket/`notify-send` 失败只写 stderr 一行日志，不重试、不阻塞巡检；子进程全部走 `CommandRunner` 可注入单测；`DSH_TASK_MANAGER_NOTIFY=0` 可整体静默 OS 通道（E2E 夹具用）。

### 任务附件（图片 / 视频 / 文件）

另注册 2 条 TS 宿主侧二进制路由（不进 Rust `http.routes`，绕过现有 JSON 512 KiB 上限与纯字符串通道）：

- `POST /plugins/dsh-task-manager/attachments/upload?name=<encoded>&kind=image|file`
  - `kind=image`：读取上限 `min(imageLimits.maxImageBytes, imageLimits.maxMessageImageBytes)`（默认 50 MiB），只接受 `image/png|jpeg|webp|gif` 四种栅格图，超限返回 `413 { code: 'IMAGE_TOO_LARGE' }`，坏类型返回 `415 { code: 'UNSUPPORTED_IMAGE_TYPE' }`；写入 `ctx.attachments.saveImages`（归一化 + 内容寻址），返回 `{ kind: 'image', attachment: ImageAttachmentRef }`。
  - `kind=file`：视频及任意文件逐 chunk 流式写入 `ctx.attachments.saveFileStream`（不缓冲、不落临时文件、不设大小上限），返回 `{ kind: 'file', attachment: FileAttachmentRef }`；客户端中断时通过 `AbortController` 中止写入。
- `GET|HEAD /plugins/dsh-task-manager/attachment?taskId=<taskId>&id=<attachmentId>`
  - 先用 Rust RPC `task.attachment_ref { taskId, attachmentId }` 校验附件确实登记在该任务上（不存在/不属于该任务返回 404），不接受任意路径或任意 id。
  - 图片：`ctx.attachments.readImage` 返回原图字节，`Content-Type` 取 `mediaType`，`Cache-Control: private, max-age=31536000, immutable`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`。
  - 文件/视频：`ctx.attachments.fileHostPath` 取宿主绝对路径并 `fs.stat` 校验大小 == `ref.bytes`；支持单段 `Range: bytes=a-b`（206 + `Content-Range`/`Accept-Ranges`/`Content-Length`），不合规区间返回 416；无 Range 返回 200 完整流；用 `createReadStream` + `pipe(res)` 流式输出，不整文件入内存；MIME 按扩展名映射（mp4/webm/mov/mkv/avi/m4v/ogv 等，其余 `application/octet-stream`）；`HEAD` 只回头部（含 Range 时的 206 头）。
  - 其它方法 405（`Allow: GET, HEAD`）；缺参数 400；附件服务未装配 503；失败响应统一 `{ error, code }` 且 `Cache-Control: no-store`。

任务记录（`TaskRecord.attachments`，serde default，旧任务透明）只保存引用：`image` 为 `{ attachmentId, mediaType, bytes, width, height, name? }`，`file/video` 为 `{ attachmentId, name, bytes }`，每项带 `addedAt`，`kind` 为 `"image" | "file"`。单任务最多 **20** 个附件（`MAX_TASK_ATTACHMENTS`），按 `attachmentId` 去重，校验失败返回 `INVALID_INPUT`；`task_create`、`task_refactor.upsertTasks[]`（提供则替换，不传保留）与 `POST /tasks` 都接受 `attachments`，`task_refactor.mergeTasks[]` 合并为并集去重（目标在前）。

**大视频策略与限制：**

- 视频一律走 `kind=file` 的流式通道，不经 `kind=image`（不受 50 MiB 图片上限与图片归一化约束），也不进多模态图片通道；`task-manager.db` 只增几百字节的 ref。
- 上传与读取都不整文件入内存：上传按 `IncomingMessage` 背压流式写盘，读取按 `createReadStream` + Range 206 按需切片，浏览器 `<video>` 可拖动进度。
- 不抽首帧缩略图、不做服务端转码（浏览器 `preload="metadata"` 自取首帧）；文件名只作展示与 MIME 推断，不参与宿主路径拼接（`fileHostPath` 由 attachment 服务按 `attachmentId` 解析）。
- 未挂到任务的上传对象是未引用附件，由 `~/.dsh/bin/dsh-disk-gc.mjs` 在 2 小时后回收；任务删除不删字节（内容寻址共享）。
- 现有 JSON 端点（`POST /tasks` 等）仍保持 512 KiB 上限，只携带附件 ref（几十个也远低于上限），附件字节永不进 JSON。

## 任务附件（Rust 数据模型）

`rust/src/models.rs`：`TaskAttachment`（tag=`kind`，`image`/`file` 两态）、`ImageAttachmentRef`、`FileAttachmentRef`、`MAX_TASK_ATTACHMENTS = 20`、`validate_task_attachments` 与 `merge_task_attachments`。RPC 新增 `task.attachment_ref { taskId, attachmentId }`（兼容 `id` 别名）→ `{ attachment: TaskAttachment | null }`。

## 构建与测试

```bash
cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml
nub run typecheck
nub run test
nub run build
```
