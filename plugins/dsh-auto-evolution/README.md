# dsh-auto-evolution

DSH 夜间自进化（默认 22:00–05:00）：两条线 + 自动化观察台 + 每次提示词注入 PS2（pstool）工具清单。

## 两条线（功能清单）

### 记忆 → 技能线（固定 10 路 AI 并发）

- 读取全部 OpenViking 记忆（`~/.openviking/data/viking/default/user/default/memories/**` 与 `peers/*/memories/**`），逐文件 sha256。
- 归档：本轮新增/变更的记忆复制到 `~/.dsh/auto-evolution/runs/<runId>/memory-archive/files/` 并写 `index.json`；`memory-index.json` 保存已见哈希。
- 候选漏斗只放行规则类：`rules` / `preferences` / `tools` / `skills` / `identity|profile|soul`，以及带明确规则结构的 `experiences`（标题含规则/流程/步骤/检查清单等）；`events` / `trajectories` / `entities` / `cases` 只归档、不送模型（实测候选 5317 → 77）。
- 固定 10 个 worker 从共享队列取候选调用 auto-router（`model=auto`），判定 `event` vs `rule/skill`；已判定（同 sha）不重复调用。
- 技能先写 staging（`~/.dsh/auto-evolution/staging/skills/`）：质量评分（正文结构/长度/描述/命名，0–100）+ 启发式相似去重（描述 trigram 75% + 名称过滤通用词后的 token 25%，默认阈值 0.35，挡近重复改写；索引包含运行时全部技能与待审项）。
- 每次运行结束后按 `publishMaxPerNight`（默认 10）把当前轮质量达标的 staging 技能发布：项目相关 → `<项目>/.dsh/skills/<name>/`（peer id `-home-sx-projects-ps-tool` 可反解项目路径），通用 → `~/projects/my-skills/_auto/<name>/` 并软链到 `~/.dsh/skills/<name>`；其余留在 staging 待审。
- `generated-skills.json` / `staged-skills.json` 记录来源、质量分、来源行与运行 ID；空内容/超长截断/无效丢弃、重名自动加 `-2` 后缀。

### 今日绘图 → 技能 / 预处理 / PS2(pstool) 工具线（固定 10 路并发）

- 扫描今天的绘图产物：默认目录 `~/projects/ps-tool/workspace`、`~/.local/share/pstool`、`~/.dsh/auto-evolution/inbox/drawings`（可用 config.json 的 `drawingDirs` 覆盖），**默认不再扫描 `~/Pictures`**，遍历时忽略任意 `Screenshot(s)` 目录；识别当天 mtime 的图片与 `images.json` / `manifest.json` 清单（带上 prompt/model/size/seed/steps/status/attempt/durationMs）。
- 元数据门槛：默认 `drawingRequireMetadata: true`；发现文件但都没有 prompt/model/seed/steps/taskId 等元数据时，直接标记跳过（`gateSkipped=1`）、**不发起任何 LLM 调用**，只写一条“缺少元数据”问题；设 `drawingRequireMetadata: false` 可强制分析。
- 有合格产物时**恰好 10 次调用**：10 个分析视角各一个 worker（提示词与构图 / 模型与参数 / 预处理与后处理 / 失败与重试 / 成本与速度 / 技能沉淀 / DSH 与工具链问题 / PS2(pstool) 工具链 / 归档与命名 / 质量评估），不多不少；每个视角按自己的关注点从合格产物中挑最相关的前 `drawingPerViewItems`（默认 5）个，缺元数据的项禁止模型臆测。
- 产出：技能候选先写 staging，随后与其他线一起按限额发布；每个视角最多取 `drawingSkillsPerAspect`（默认 1）个技能候选；工具提案/DSH bug/其他问题跨视角按文本相似度去重后写入 `runs/<runId>/proposals/`。
- 限制：默认只把清单元数据送给模型（不含像素）；DSH/工具链 bug 记录为可执行提案，不自动改生产源码。

## 自动化观察台

- 宿主半边启动只读 HTTP：`GET http://127.0.0.1:10030/observatory`（JSON）、`/report/latest`、`/report?date=YYYY-MM-DD`、`/health`。端口可用 `port` 配置或 `DSH_AUTO_EVOLUTION_PORT` 覆盖。输出中的 `skill` / `staged` 条目会从 `generated-skills.json` / `staged-skills.json` 只读补齐 `description`、`scope`、`projectPath`，供面板展示摘要与范围徽章。
- 浏览器半边注册侧边栏「自动化观察台」入口与主面板（10 秒轮询 + 手动刷新，只读展示）：头部状态条与摘要 KPI（本轮产出、待审技能及质量分布、AI 调用、最近运行耗时）→ 两条线运行状态卡（状态徽章 + 并发路数 + 关键计数，仅在有进行中任务时展开任务列表）→ 本轮优化产出（按类型分组卡片：待审技能 / 新技能 / 工具提案 / DSH bug / 其他问题 / 记忆归档；组头给出数量、质量分布、通用/项目分布；支持类型筛选、名称/描述/来源搜索、每组默认前 8 条可展开；条目折叠后可复制发布 / 丢弃命令与文件路径）→ 每日报表（Markdown 渲染为标题/列表/行内强调与代码，>12 条的小节默认折叠并显示条数，可切回原始 Markdown）→ 默认折叠的两条线功能清单与 PS2 工具清单。样式走 `--md-sys-color-*` 角色令牌、单次 `<style>` 注入、容器查询断点（960 / 720 / 640 / 520），无动画。
- 日报：`~/.dsh/auto-evolution/reports/<日期>.md`（同时写 `latest.md`），包含运行概况、两条线统计、昨天晚上完成的优化、现在正在进行的优化、需要关注。

## 每次提示词注入 PS2(pstool) 工具清单

- `pstool --help` 解析生成 `~/.dsh/auto-evolution/ps2-tools.json`（夜间运行与 `cli.mjs catalog` 时刷新；缺失时用内置清单兜底）。
- 宿主半边通过 `ctx.systemPrompt.section({ name: 'auto-evolution:ps2-tools', ... })` 在每次组装提示词时读取并注入清单 + 规则：每次提示词先读 PS2 工具清单；可联网且 PS2 工具能快速执行时优先用 PS2 工具（pstool）。

## 运行与调度

- `~/.dsh/bin/dsh-auto-evolution.sh [run|report|status|catalog|skills] ...`
- 技能审阅：`skills list` 查看待审/已发布自动技能；`skills publish <name...>` 或 `--all [--force]` 手动发布；`skills reject <name...>` 丢弃待审；`skills retire <name...>` 把已发布自动技能移到 `~/.dsh/auto-evolution/retired-skills/` 并删运行时软链（只允许 registry 内的自动技能）。
- systemd user：`dsh-auto-evolution.timer`（每天 22:00 启动 `dsh-auto-evolution.service`；脚本自身在 22:00–05:00 窗口外拒绝运行，窗口内到达 05:00 会中止剩余任务）；`dsh-auto-evolution-report.timer`（05:00 兜底重写日报）。
- 手动强制：`--force`（窗口外也运行，默认最长 3 小时）。状态文件：`~/.dsh/auto-evolution/state.json`、`runs/<runId>/`、`reports/`。
- 配置（可选）：`~/.dsh/auto-evolution/config.json`，常用键：`drawingDirs`、`drawingRequireMetadata`（默认 true）、`drawingMaxItems`（50）、`drawingPerViewItems`（5）、`drawingSkillsPerAspect`（1）、`memoryMaxItems`（120）、`publishMaxPerNight`（10）、`minSkillQuality`（60）、`dedupeSimilarity`（0.35）、`forceMaxHours`（3）。
- 环境变量：`DSH_AUTO_EVOLUTION_DIR`（状态目录）、`DSH_AUTO_EVOLUTION_ENDPOINT`（默认 `http://127.0.0.1:10003/v1`）、`DSH_AUTO_EVOLUTION_MODEL`（默认 `auto`）、`DSH_AUTO_EVOLUTION_MAX_MEMORY_ITEMS`、`DSH_AUTO_EVOLUTION_LLM_TIMEOUT_MS`、`DSH_AUTO_EVOLUTION_DRAWING_DIRS`（冒号分隔）、`DSH_AUTO_EVOLUTION_PORT`。

## 测试

- `node tests/selftest.cjs`：包契约、观察台采集/HTTP（含技能登记表元数据补齐）、PS2 解析与提示词、client bundle 契约（slot 注册、样式令牌/断点/无动画断言、产出分组聚合与日报解析 helper）。
- `node --test tests/orchestrator.test.mjs`：假 LLM 端到端 + 单元测试（窗口外跳过、归档、候选漏斗、最大并发=10、绘图恰好 10 次、元数据门槛 0 调用、按视角挑选、技能 staging/相似去重/限额发布/发布驳回回滚 CLI、日报、二次运行去重）。

## 文件

- `lib/index.js` host：HTTP 观察台服务 + systemPrompt PS2 清单注入。
- `lib/observatory.js`：状态采集与 HTTP 路由。
- `lib/client.js`：侧边栏「自动化观察台」+ 主面板。
- `orchestrator/cli.mjs`：run / report / status / catalog / skills 入口；`orchestrator/lib/skills.mjs`：质量评分、去重、staging、发布与回滚；其余 lib 含状态、LLM 客户端与并发池、记忆线、绘图线、日报、PS2 清单。
- `tests/*`：离线自检与端到端测试。
