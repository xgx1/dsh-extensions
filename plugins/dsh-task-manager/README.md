# dsh-task-manager (v0.9.0)

DSH Web GUI 统一任务台：**薄 TypeScript 边界负责 DSH Cordis 交互与界面渲染，全部业务逻辑运行在常驻 Rust 核心（`dsh-task-manager-core`，双向 NDJSON over stdio）**。

单插件统一替代：`dsh-sidebar-taskbar`（侧边栏实时状态栏）、`dsh-resume-sessions`（重启中断续跑）与 `dsh-super-agent`（外部触发与安全 worktree 隔离）。任务台维护**任务清单、项目编排图（功能目标圈 + 多验收圈）与模型路由/返工自动升级**；会话内步骤拆解与进度仍由官方 `@deepseek-ai/dsh-timeline` 独占管理，并只读同步进下方进度图表。

侧边栏「会话任务栏」按 waiting → running → done 列出会话，但**不列出任务台自己派发的会话**（会话 summary 的 `agentPreset` 为 `task-console-global` / `task-console-project` / `task-exec`，含它们的子 agent 谱系）；这些会话仍从任务台面板打开，旧的 `/sidebar-done` 记录在下次归约时被剔除。

## 架构分层

```
DSH Host / Web (TypeScript)              dsh-task-manager-core (Rust)
  src/index.ts        -- RPC req/res ->  main.rs / rpc.rs   12 条 RPC 方法
  src/tools-entry.ts  -- tool.call   ->  tools.rs           8 个角色鉴权工具
  src/host-bridge.ts  <- host_req    --  orchestrator.rs    两层路由/重构/自动链式调度/模型升级/续跑
                                         graph.rs           纯 DAG 校验/级联暂停/软硬验收门禁
  src/client/         -- HTTP API     ->  http.rs            26 条 Rust 路由 + 2 条 TS 附件流式路由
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
| `task_acceptance_submit` | `exec`, `project`, `general` | 验收裁决：`pass` 硬校验必填人工测试文档（`launch` 启动命令 / `deviceNotes` 设备说明 / `features` 功能点清单 / `readingList` / `passCriteria` / `changedFiles` / `notDone`，且 howToTest/expected/passCriteria 不能只写「符合预期」这类空话），写作要求见 `briefs::MANUAL_GUIDE_RUBRIC`。两条路径同一套文档：验收圈（`gateId`）落到 gate，固定时段批量 AI 验收（`taskId`）落到任务卡并展示在人工勾选清单。`reject` 打回原开发/测试会话返工 |
| `task_list` | 全部角色 | 查询任务清单、项目编排图、模型路由配置与管理器注册表 |

## 提问与迟答

- 普通询问统一调用 `ask_user_question`；全局及项目管理器白名单均放行该工具。默认发卡后继续，可多次新增并随时补答；只有立即需要本人决定时才传 `wait: true`。
- 需要写入任务记录的询问用 `task_question`。默认不改变执行状态；`blocking: true` 或安全门才暂停，全部阻塞卡片答完才继续。推荐、默认项和选项仅供手动选择，不倒计时、不代答。已结束的执行或测试会话由新会话接力，人工锁定的终态不自动重开。
- v3 待审卡只提交明确填写的答案；`POST /decisions` 的 `items` 每项须有非空 `userAnswer`，不能用 `dismiss` 或 `confirmDefault`。存量自动记录仍可人工更正；历史问题期限和 `questionGraceMs` 不再触发任何提交。各自治等级的其他验收、定型策略不变。

## HTTP 路由（`/plugins/dsh-task-manager`，33 条）

（完整清单见 `http.rs` 的 `ROUTES`；以下为常用入口，其余为 v3 工作台、主动提醒与运维路由）

- `GET /state`、`GET /context`
- `POST /dispatch`、`POST /tasks`、`POST /start`、`POST /answer`、`POST /status`
- `POST /graph/action`（定稿/取消定稿、暂停/恢复、启动目标、验收/打回升级返工、请求重构）
- `GET|PUT /routing`（管理器推荐模型、AI 自动选模开关、返工升级阶梯与实时模型目录；`PUT` 保存前拒绝宿主未提供的路由）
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

## 模型路由白名单（管理者 / 员工 / 验收）

配置字段（任务台 SQLite `meta.model_routing`，经 `GET|PUT /routing` 读写）：`escalationLadder`（返工/异常升级阶梯）、`managerModel`（管理者推荐模型）、`acceptanceModel`（验收推荐模型）、`aiAutoSelect`（是否允许任务卡自带 `model`）。**允许集合以配置为准，宿主 `availableModels` 只是可选来源，不是许可来源。**

| 会话族 | preset | 允许路由 | 选模规则 |
| --- | --- | --- | --- |
| 管理者（全局 / 项目 console） | `task-console-global`、`task-console-project` | `escalationLadder ∪ {managerModel}` | 先试 `managerModel`，不可用（未配置/未注册/已下线）则按阶梯顺序取第一档，并写 `[routing]` 日志 |
| 员工执行会话（含测试会话） | `task-exec` | 仅 `escalationLadder` | 开发初始档位封顶阶梯倒数第二档（已升级/越界索引时 clamp 到顶）；测试会话取高开发一档（单档阶梯与开发同模）；打回/配额/异常换代沿阶梯升档；阶梯为空直接拒绝派发 |
| 验收会话 | `task-exec`（验收 brief） | `escalationLadder ∪ {acceptanceModel}` | 显式 `acceptanceModel` 优先，否则取该验收圈任务最高测试档（clamp 到阶梯顶）；阶梯为空且无 `acceptanceModel` 直接报错 |

强制点（全部在 Rust 侧，TS/UI 只是展示，不能绕过）：

- 下发层 `apply_session_model`（`rust/src/orchestrator.rs`）：所有会话模型下发（新会话创建、测试会话、打回返工、配额/异常换代、验收会话、管理者会话）都先校验「在配置集合内 + 宿主 catalog 提供」，不合法即返回 `INVALID_INPUT` 并写 `[routing] refused to dispatch ...` 日志，调用方随之中止（worktree 回滚）或在 reason 里记「模型未生效」。
- 任务卡选模：`task_create` / `task_refactor` 的 per-task `model` 只有在 `aiAutoSelect` 开启且**在阶梯内**、且宿主提供时才写入；旧任务卡的阶梯外 `model` / `test_model` / 越界 `escalationIndex` 在启动时忽略并记日志，回落到阶梯内。
- 保存层 `save_routing_checked`（`PUT /routing`）：含宿主未注册 provider / 已下线模型的路由整单拒绝且不落库。
- 漂移告警：`/state` 与 `GET /routing` 的 `routingWarnings` 把「配置里出现宿主未提供的路由」「阶梯为空」显示在任务台顶部横幅；保存后不回写，用于事后配置漂移。

生效时间：路由配置存在任务台 SQLite 里，**每次派发/升级/换代时现读**，所以改完 `PUT /routing` 立即对下一次派发生效，无需重启进程；已经在跑的会话保持当前模型，直到它下一次被派发、升级或换代时才重新下发；GUI 每次刷新 `/state` 就拿到最新配置与告警。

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

`rust/src/models.rs`：`TaskAttachment`（tag=`kind`，`image`/`file` 两态）、`ImageAttachmentRef`、`FileAttachmentRef`、`MAX_TASK_ATTACHMENTS = 20`、`validate_task_attachments`、`merge_task_attachments` 与 `DispatchBundle`（快速派发附件暂存包）。RPC 新增 `task.attachment_ref { taskId, attachmentId }`（兼容 `id` 别名）→ `{ attachment: TaskAttachment | null }`。

### 附件下发链路（派发 / 执行 / 测试 / 验收）

- `POST /dispatch` 收 `attachments` 后把附件包写进 `dispatch_bundles(session_id, text_hash, attachments, created_at)`，并在推荐给大管理器的简报里写出 `dispatchId` 与附件清单（`## 任务附件（N 个，已随本消息以附件块送达）`）；一次派发的附件也作为 `image`/`file` 内容块随消息送达。没有附件时不产生 `dispatchId`，简报字节级不变。
- `task_dispatch` 接受 `dispatchId`：显式传入则取走并消费该批次（`session_id` 不属于调用会话/全局会话时 `Forbidden` 且批次放回）；未传时按 `caller session + 文本 sha256 + 5 分钟窗口` 兜底匹配；批次不存在/已用或超窗漏传时在返回文本与 `attachmentWarning` 里提示，附件不挂卡片。
- 附件合并进任务卡片：新建任务直接带上；复用已有卡片时 `merge_task_attachments` 并集去重。
- 执行（`task_start`）、测试会话、验收会话的简报与首条消息都带该任务附件；验收会话汇总验收圈目标下**全部任务**附件并集去重（截断到 `MAX_TASK_ATTACHMENTS`）。
- `host-bridge.ts` 把 `attachments` 里的 `image`/`file` 转成 DSH `content` 块（文本模型把图片投影成占位、文件投影成只读句柄路径；未知 `kind` 忽略），其余提醒/问答/汇报类消息不带附件。

## 构建与测试

```bash
cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml
nub run typecheck
nub run test
nub run build
```
