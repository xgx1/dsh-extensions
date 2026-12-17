# dsh-scoped-input

受控桌面输入/观察工具插件：把 niri scoped-input fork 的 `scoped-target` / `scoped-shot` 与
`agent-seat-probe` 包装成 DSH 会话工具，供 `task-exec` / `task-console-global` / `task-console-project` / `all` 预设使用。

## 工具面

| 工具 | 作用 |
| --- | --- |
| `desktop_list` | 列出 agent 桌面（`~/.dsh/agent-desktops/*/desk.json`，校验 pid + wayland/niri socket 存活）、生产桌面状态、当前会话工作区与 key、探针目录 |
| `window_list {desktop?, app_id?, title?}` | `niri msg -j windows`；默认当前会话的 agent 桌面，`desktop:"prod"` 只读列生产窗口 |
| `window_info {desktop?, window_id}` | 窗口元数据 + `scoped-target info`（尺寸/pid/app_id） |
| `window_shot {desktop?, window_id, path}` | `scoped-shot` 单窗 PNG（不碰剪贴板） |
| `window_pin {desktop?, window_id}` | `scoped-target <id>` 钉住 agent-0 席位投递目标（先校验窗口存在） |
| `window_unpin {desktop?}` | `scoped-target none` |
| `seat_input {desktop?, window_id, action, ...}` | 钉住指定窗口后调 `agent-seat-probe agent-0 ...`：click/motion/key/keys/text/wheel/drag/seq，千分比坐标或 `px:true` |

刻意不暴露：剪贴板、`bring_to_front`/`focus-window`、`kill_app`、任意 shell。

## 桌面解析

- `desktop` 省略/`auto`/`agent`：按会话工作目录算工作区根（向上找 `.git`/`AGENTS.md`/`.dsh`；git worktree 归一到主仓根；`$HOME` 不是工作区），
  找对应 `ws-xxxxxxxx` agent 桌面；每次调用重新校验 `desk.json` 的 pid、wayland socket、NIRI socket 存活。不存活就报错，**不会回退到生产桌面**。
- `desktop:"prod"`：`wayland-1` / `:0` / 当前活着的 `niri.wayland-1.*.sock`；输入仍只走 `agent-0` 席位（不动 seat0 焦点）。必须显式传才碰生产。
- `desktop:"ws-xxxxxxxx"`：直接指定 `desktop_list` 里的 agent 桌面。

## 二进制与配置

默认查找顺序：插件配置 `binDir` → 环境变量 `DSH_SCOPED_INPUT_BIN_DIR` → `~/.local/lib/agent-seat-probe/bin` → `/usr/local/lib/agent-seat-probe/bin` →
`/mnt/Storage/projects/System/repos/agent-seat-probe/target/{release,debug}` → `/mnt/Video2/System/repos/agent-seat-probe/target/{release,debug}`。
目录里需要 `agent-seat-probe`、`scoped-target`、`scoped-shot`、`sink` 四个文件都存在。
`niri` 默认 `/usr/local/bin/niri`（可用配置 `niriBin` 或 `DSH_SCOPED_INPUT_NIRI_BIN` 覆盖）。

配置项（都在 `apply(ctx, config)` 的 config 里，全部可选）：`binDir`、`niriBin`、`runtimeDir`、`prodWayland`（默认 `wayland-1`）、
`prodDisplay`（默认 `:0`）、`timeoutMs`（默认 20000）、`maxTimeoutMs`（默认 120000）、`maxOutputBytes`（默认 131072）。

## 挂载

在 `~/.dsh/profiles/web/cordis.patch.toml` 的 `preset-all` / `preset-task-console-global` / `preset-task-console-project` / `preset-task-exec`
的插件列表里各加一行：

```toml
[[entry.insert.config.plugins]]
id = "scoped-input"
name = "dsh-scoped-input"
```

不依赖 `computerUse` 单例注册，可并发挂到多个任务会话；宿主级 `cua` 仍只在 `all`（单例限制未改）。

## 测试

```bash
cd /mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-scoped-input
node --test tests/*.test.mjs
```

单测用假的探针脚本与 Unix socket 验证桌面解析/key 归一、工具参数校验、argv 构造与调用顺序；
真实链路用 `sink` 靶窗在 agent 桌面做端到端（见任务汇报证据）。
