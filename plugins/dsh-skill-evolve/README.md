# dsh-skill-evolve

把 [hermes-agent-self-evolution](https://github.com/xgx1/hermes-agent-self-evolution)（fork 自 NousResearch/hermes-agent-self-evolution，MIT）的 SKILL.md 自进化 CLI 包成 DSH host 工具。上游代码不在本插件里，而在技能分组仓 `dsh-extensions/skills/hermes-skill-evolution`（git submodule，含 DSH 操作说明 `SKILL.md`）。

## 三个工具

| 工具 | 对应上游命令 | 返回 |
|---|---|---|
| `skill_evolve_dry_run` | `python -m evolution.skills.evolve_skill --dry-run ...` | 本地前置校验（不调模型、不联网）：`ok`、`status`（通过为 `dry_run`）、`loadedSkillPath`、`stdout/stderr/text` |
| `skill_evolve_run` | 同上，**不带 `--apply`** | `runDir`、`status`、`candidatePath` + `candidate`、`diffPath` + `diff`、`metricsPath` + `metrics`、`text`（含 candidate/diff/stdout/stderr）；**永不传 `--apply`** |
| `skill_evolve_status` | 只读文件系统，不起子进程 | 给 `runDir` 读该次运行的 `metrics.json` 摘要 + `skill.diff` + 产物清单；不给则扫 `outputDir` 列最近运行（可按 `skill` 过滤、`limit` 1..100 默认 10）+ 环境自检 |

上游 CLI 的 `--apply` 在插件里没有对应参数，调用参数里出现 `apply` 会被 schema（`additionalProperties: false`）和 execute 双重拒绝（报「永不传 --apply」）。

## 配置（profile 的 `cordis.patch.yml|toml`，id `dsh-skill-evolve`）

| 键 | 默认 | 说明 |
|---|---|---|
| `python` | `~/.dsh/venvs/hermes-evolve/bin/python`（Windows：`Scripts/python.exe`） | 解释器路径；用 `python -I -c <bootstrap> <repo> ...` 跑上游（同上游 `evolve.sh` 的 bootstrap，不经过 shell） |
| `repo` | `<插件目录>/../../skills/hermes-skill-evolution` | 上游检出（需有 `evolution/skills/evolve_skill.py`） |
| `apiBase` | `http://127.0.0.1:10003/v1` | 默认透传 `--api-base` 到本机 auto-router（loopback）；传空串表示不传，单次可用 `apiBase` 覆盖 |
| `apiKeyEnv` | 无 | 透传 `--api-key-env`：环境变量**名**，不是 key |
| `reflectionApiBase` / `reflectionApiKeyEnv` | 无 | 透传同名参数，把 reflection 模型放另一端点 |
| `allowRemoteEndpoint` | `false` | 透传 `--allow-remote-endpoint`；公网端点必须 https 且显式开启 |
| `outputDir` | `~/.dsh/tmp/hermes-evolve-output` | `--output-dir`；候选/ diff / metrics 写在这里（不污染会话目录与技能软链目标） |
| `timeoutMs` | `600000` | 单次调用默认超时（毫秒） |
| `maxTimeoutMs` | `3600000` | 单次 `timeoutMs` 上限 |
| `maxOutputBytes` | `262144` | `stdout` / `stderr` / `candidate` / `diff` 超过时保留头尾并标 `truncated` |

## 依赖 venv（本机已建）

```bash
uv venv ~/.dsh/venvs/hermes-evolve --python 3.12
uv pip install --python ~/.dsh/venvs/hermes-evolve/bin/python 'dspy[optuna]>=3.5.0,<4' 'pyyaml>=6.0' 'click>=8.0' 'rich>=13.0'
```

实测：venv 为 CPython 3.12.14，`dspy 3.5.0`、click、rich、pyyaml 已装（39 个包）。上游同样可以直接用 `PYTHON=$HOME/.dsh/venvs/hermes-evolve/bin/python ./evolve.sh ...`。

## 参数（按真实 `--help` 对齐）

- 公共：`skill`（必需，名字或 SKILL.md/技能目录路径）、`evalSource`（`synthetic` / `golden` / `sessiondb`，CLI 默认 `synthetic`）、`datasetPath`、`optimizer`（`gepa` / `mipro`，默认 `gepa`）、`metric`（`judge` / `heuristic` / `exact`，默认 `judge`）、`evalModel`、`optimizerModel`、`judgeModel`、`apiBase`、`apiKeyEnv`、`reflectionApiBase`、`reflectionApiKeyEnv`、`allowRemoteEndpoint`、`requestTimeout`、`lmRetries`、`iterations`、`hermesRepo`、`allowSessionData`、`noLessonProbes`、`timeoutMs`。
- `skill_evolve_run` 额外：`maxLmCalls`、`maxWallSeconds`、`outputDir`、`runTests`、`scoreSavedTask`、`claudeProjects`；并**必须**给 `evalModel` 与 `optimizerModel`（live run 上游必填）；`evalSource=golden` 必须给 `datasetPath`；`metric=exact` 只能配 `evalSource=golden`（本地先抛中文错误）。
- `skill_evolve_status`：`runDir`、`outputDir`、`skill`、`limit`。

### 真实进化的端点与护栏（本机 auto-router）

- `evalModel` / `optimizerModel` 必须带 provider 前缀（上游 `ModelFactory` 对自定义端点强制要求含 `/`）。本机 auto-router 的 `/v1/models` 只有 `auto`、`auto-bg`：写 `openai/auto`（task/judge/dataset 角色）与 `openai/auto-bg`（reflection 角色）即可；裸 `auto` 会被 dspy 路由拒绝。dspy 3.5.0（本 venv 未装 litellm，走 lm15 原生引擎）离线解析为 `openai-chat:auto` / `openai-chat:auto-bg`，向 `http://127.0.0.1:10003/v1/chat/completions` 发的请求体 `model` 分别是 `auto` / `auto-bg`。
- 默认 `apiBase=http://127.0.0.1:10003/v1` 是 loopback：不需要 `allowRemoteEndpoint`（只有公网端点才需 https + `true`）。`apiKeyEnv` 留空即可：上游发占位 key `sk-local-no-key`，auto-router 不校验入站 `Authorization`（转发时丢弃并换成池内 key）。若设了 `apiKeyEnv`，变量名必须在 DSH 进程环境里存在，否则模型构造阶段就报 `environment variable ... is unset or empty`。
- dry-run 只做本地校验（技能可加载、frontmatter/约束、端点与模型前缀、key 解析），**不检查模型可用性、不加载数据集、不写产物**；模型名是否真能出结果要等首次 live run。
- GEPA 较慢：每次调用传 `maxLmCalls` / `maxWallSeconds` 护栏，并让 `maxWallSeconds < timeoutMs/1000`，先由上游干净地以退出码 5 收尾并落盘 baseline/候选，而不是被插件 `timeoutMs` SIGKILL（`status=timeout`，读不到 runDir）。`timeoutMs` 受配置 `maxTimeoutMs`（默认 3600000）封顶，要跑更久先在 profile 提高 `maxTimeoutMs`。首跑小预算示例：`iterations: 2`、`maxLmCalls: 100`、`maxWallSeconds: 900`、`timeoutMs: 1200000`。
- `outputDir` 默认 `~/.dsh/tmp/hermes-evolve-output`，live run 才创建。它在 `~/.dsh/tmp` 下，`dsh-disk-gc` 默认清 7 天前的 tmp 顶层条目；要长期保留的候选请另行拷贝。
- dspy 首次完成 LM 调用时会尝试拉一次模型价格元数据（5 秒超时，失败自动用内置快照，不影响路由）；离线/慢网环境可在 DSH 进程环境设 `LITELLM_LOCAL_MODEL_COST_MAP=true` 直接跳过这次外网请求。

## 结果与退出码

- `ok` = 退出码 0 且未超时；退出码 3/4/5 是正常业务结果，`ok=false` 但可能已有产物：
  - `0` → `status: improved`（或读 `metrics.json` 的 `status`）
  - `1` → `error`；`3` → `no_improvement`；`4` → `too_few_examples`；`5` → `budget_exhausted`（此时 `candidatePath` 优先取 `evolved_candidate.md`——`evolved_skill.md` 是 baseline 副本）；超时 → `timeout`
- `skill_evolve_run` 从 stdout 的 `Output saved to <runDir>/` 解析 `runDir`，随后读 `metrics.json`、候选（`evolved_candidate.md` 优先，否则 `evolved_skill.md`）、`skill.diff`、`baseline_skill.md`。子进程环境设 `COLUMNS=4096`，避免 Rich 把长 `Loaded:` 行折行导致解析失败。

## 安装到 profile（已安装）

已注册进 `~/.dsh/profiles/web`：`package.json` 的 `dependencies` 含 `"dsh-skill-evolve": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skill-evolve"`，`dsh.profile.bundles` 含 `dsh-skill-evolve`；`dsh --profile web --dump-config` 中该条目没有 `config`（全部用插件默认值）。技能本体（`hermes-skill-evolution`）由 `install-skill.sh` 软链为 `~/.dsh/skills/hermes-skill-evolution`。重装或换路径时：改这两处 → `nub install --prefer-offline` → `~/.dsh/bin/dsh-all-restart.sh dsh-web.service`。

## 自检与证据

### `node tests/selftest.mjs`（在插件目录下跑，退出码 0；不联网）

覆盖：3 个工具注册与 schema 形状；参数校验报错文案（缺 skill/缺模型/`apply` 拒绝/evalSource/limit/timeoutMs/lmRetries/golden 缺 datasetPath/exact 非 golden）；真实上游 CLI `--help` 断言（`--skill TEXT`、`--dry-run`、`--apply`）与真实 `skill_evolve_dry_run`（fixture demo-skill：`ok=true`、`status=dry_run`、`loadedSkillPath=.../demo-skill/SKILL.md`、stdout 含 `DRY RUN`；不存在技能退出码 1）；stub 子进程离线覆盖 `skill_evolve_run` 全参数透传、断言 argv 无 `--apply`、runDir/candidate/diff/metrics 解析、预算耗尽优先 `evolved_candidate.md`、样本不足退出码 4、`timeoutMs` 超时杀进程、`AbortSignal` → `AbortError`、`skill_evolve_status` 的 run/runs 两种模式与缺目录报错、仓库缺失/python 缺失可读错误、装载期配置校验。

实际输出：

```text
dsh-skill-evolve selftest 通过：三个工具 + 参数校验 + 真实 CLI dry-run(已跑) + stub run/status/超时/取消/配置校验
```

### harness schema 校验（一次性命令，未入库）

用 `deepseek-harness/packages/core/tools/lib/index.js` 的 `assertSupportedJsonSchema` 校验 3 个工具的 `parameters` 与 `output.schema`，再用 `validateJsonSchemaValue` 校验真实 dry-run 输出、真实 status 输出、run 输出样例：

```text
schemas OK for 3 tools
dry output validate violations: []
status output validate violations: []
valid args violations: []
apply arg violations: ["\"value.apply\" is not a declared property (additionalProperties: false)"]
run/status output value validation OK
dry status: dry_run true loaded: /mnt/Storage/projects-legacy/MyAI/dsh-extensions/skills/hermes-skill-evolution/examples/hermes-agent-fixture/skills/testing/demo-skill/SKILL.md
```

### 技能包装

- 分组仓：`dsh-extensions/skills/hermes-skill-evolution` = fork `xgx1/hermes-agent-self-evolution` 的 submodule（commit `bca4179`；上游 `56bd77e`），保留上游全部目录结构，仅新增根 `SKILL.md`（frontmatter name `hermes-skill-evolution`）与 `README.dsh-local.md`。
- `./install-skill.sh --dry-run` 识别 `hermes-skill-evolution <- .../skills/hermes-skill-evolution`，并跳过 `examples/.../demo-skill`（`*/examples/*` 噪音规则）。
- 已执行 `./install-skill.sh` 建好 `~/.dsh/skills/hermes-skill-evolution` 软链（指向分组仓根）。

## 未做 / 边界

- 已在 `~/.dsh/profiles/web` 安装并加载，`skill_evolve_dry_run` / `skill_evolve_run` / `skill_evolve_status` 已出现在工具清单；profile 无覆盖，全部走默认值。
- 未跑真实 LLM 端到端进化（自检不联网，只做 `--help` / dry-run / 参数校验 / stub 子进程 + 本地假端点线格式核对）。真实 run 需要 `evalModel`/`optimizerModel`（本机 auto-router 下为 `openai/auto` / `openai/auto-bg`，见上节）。
