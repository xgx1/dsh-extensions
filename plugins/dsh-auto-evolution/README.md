# dsh-auto-evolution

DSH 夜间自进化（默认 22:00–05:00）：两条线 + 自动化观察台 + 每次提示词注入 PS2（pstool）工具清单。

## 两条线（功能清单）

### 记忆 → 技能线（固定 10 路 AI 并发）

- 读取全部 OpenViking 记忆（`~/.openviking/data/viking/default/user/default/memories/**` 与 `peers/*/memories/**`），逐文件 sha256。
- 归档：本轮新增/变更的记忆复制到 `~/.dsh/auto-evolution/runs/<runId>/memory-archive/files/` 并写 `index.json`；`memory-index.json` 保存已见哈希。
- 优先判定新增/更新的文件；`rules` / `preferences` / `tools` / `identity|profile|soul` 自动入候选，其余变更文件按规则/技能关键词预筛；事件类只归档不处理。
- 固定 10 个 worker 从共享队列取候选调用 auto-router（`model=auto`），判定 `event` vs `rule/skill`；已判定（同 sha）不重复调用。
- 规则/技能材料写成 `SKILL.md`：项目相关 → `<项目>/.dsh/skills/<name>/`（peer id `-home-sx-projects-ps-tool` 可反解项目路径；模型给出项目名也能解析到 `~/projects/<name>`）；通用 → 个人技能库 `~/projects/my-skills/_auto/<name>/`；同时软链到 `~/.dsh/skills/<name>`。
- 同内容哈希去重、无效丢弃、命名冲突自动加 `-2` 后缀；`generated-skills.json` 记录来源。本轮只处理技能部分（事件类不改写、不归档出别的类型）。

### 今日绘图 → 技能 / 预处理 / PS2(pstool) 工具线（固定 10 路并发）

- 扫描今天的绘图产物：默认目录 `~/projects/ps-tool/workspace`、`~/.local/share/pstool`、`~/Pictures`、`~/.dsh/auto-evolution/inbox/drawings`（可用 config.json 的 `drawingDirs` 覆盖），识别当天 mtime 的图片与 `images.json` / `manifest.json` 清单（带上 prompt/model/size/seed/steps）。
- 有产物时**恰好 10 次调用**：10 个分析视角各一个 worker（提示词与构图 / 模型与参数 / 预处理与后处理 / 失败与重试 / 成本与速度 / 技能沉淀 / DSH 与工具链问题 / PS2(pstool) 工具链 / 归档与命名 / 质量评估），不多不少；无产物不发起调用。
- 产出：技能候选（同上的项目/个人落点）、pstool(PS2) Rust 工具提案（`runs/<runId>/proposals/toolchain-*.md`）、DSH/工具链 bug 与问题记录（`proposals/dsh-bug-*.md`、`other-issues.md`）。
- 限制：默认只把清单元数据送给模型（不含像素）；DSH/工具链 bug 记录为可执行提案，不自动改生产源码（无人值守自动改 DSH 源码风险过高，留给下一轮会话/人工处理）。

## 自动化观察台

- 宿主半边启动只读 HTTP：`GET http://127.0.0.1:10030/observatory`（JSON）、`/report/latest`、`/report?date=YYYY-MM-DD`、`/health`。端口可用 `port` 配置或 `DSH_AUTO_EVOLUTION_PORT` 覆盖。
- 浏览器半边注册侧边栏「自动化观察台」入口与主面板：正在进行的优化（两条线状态 + 活动任务）、本轮优化产出、每日报表（可按日期切换）、两条线功能清单、PS2 工具清单。10 秒轮询 + 手动刷新。
- 日报：`~/.dsh/auto-evolution/reports/<日期>.md`（同时写 `latest.md`），包含运行概况、两条线统计、昨天晚上完成的优化、现在正在进行的优化、需要关注。

## 每次提示词注入 PS2(pstool) 工具清单

- `pstool --help` 解析生成 `~/.dsh/auto-evolution/ps2-tools.json`（夜间运行与 `cli.mjs catalog` 时刷新；缺失时用内置清单兜底）。
- 宿主半边通过 `ctx.systemPrompt.section({ name: 'auto-evolution:ps2-tools', ... })` 在每次组装提示词时读取并注入清单 + 规则：每次提示词先读 PS2 工具清单；可联网且 PS2 工具能快速执行时优先用 PS2 工具（pstool）。

## 运行与调度

- `~/.dsh/bin/dsh-auto-evolution.sh [run|report|status|catalog] [--force] [--lines=memory,drawing] [--date=YYYY-MM-DD]`
- systemd user：`dsh-auto-evolution.timer`（每天 22:00 启动 `dsh-auto-evolution.service`；脚本自身在 22:00–05:00 窗口外拒绝运行，窗口内到达 05:00 会中止剩余任务）；`dsh-auto-evolution-report.timer`（05:00 兜底重写日报）。
- 手动强制：`--force`（窗口外也运行，默认最长 3 小时）。状态文件：`~/.dsh/auto-evolution/state.json`、`runs/<runId>/`、`reports/`。
- 配置（可选）：`~/.dsh/auto-evolution/config.json`，例如 `{ "drawingDirs": ["/path/a"], "memoryMaxItems": 120, "drawingMaxItems": 50 }`。
- 环境变量：`DSH_AUTO_EVOLUTION_DIR`（状态目录）、`DSH_AUTO_EVOLUTION_ENDPOINT`（默认 `http://127.0.0.1:10003/v1`）、`DSH_AUTO_EVOLUTION_MODEL`（默认 `auto`）、`DSH_AUTO_EVOLUTION_MAX_MEMORY_ITEMS`、`DSH_AUTO_EVOLUTION_LLM_TIMEOUT_MS`、`DSH_AUTO_EVOLUTION_DRAWING_DIRS`（冒号分隔）、`DSH_AUTO_EVOLUTION_PORT`。

## 测试

- `node tests/selftest.cjs`：包契约、观察台采集/HTTP、PS2 解析与提示词、client bundle 契约。
- `node --test tests/orchestrator.test.mjs`：假 LLM 服务端到端测试（窗口外跳过、归档、记忆线最大并发=10、绘图线恰好 10 次调用且 10 路并行、技能/提案/日报、二次运行去重）。

## 文件

- `lib/index.js` host：HTTP 观察台服务 + systemPrompt PS2 清单注入。
- `lib/observatory.js`：状态采集与 HTTP 路由。
- `lib/client.js`：侧边栏「自动化观察台」+ 主面板。
- `orchestrator/cli.mjs`：run / report / status / catalog 入口；`orchestrator/lib/*.mjs`：状态、LLM 客户端与并发池、技能写入、记忆线、绘图线、日报、PS2 清单。
- `tests/*`：离线自检与端到端测试。
