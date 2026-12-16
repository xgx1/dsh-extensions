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

## 结果与退出码

- `ok` = 退出码 0 且未超时；退出码 3/4/5 是正常业务结果，`ok=false` 但可能已有产物：
  - `0` → `status: improved`（或读 `metrics.json` 的 `status`）
  - `1` → `error`；`3` → `no_improvement`；`4` → `too_few_examples`；`5` → `budget_exhausted`（此时 `candidatePath` 优先取 `evolved_candidate.md`——`evolved_skill.md` 是 baseline 副本）；超时 → `timeout`
- `skill_evolve_run` 从 stdout 的 `Output saved to <runDir>/` 解析 `runDir`，随后读 `metrics.json`、候选（`evolved_candidate.md` 优先，否则 `evolved_skill.md`）、`skill.diff`、`baseline_skill.md`。子进程环境设 `COLUMNS=4096`，避免 Rich 把长 `Loaded:` 行折行导致解析失败。

## 安装到 profile（本轮没做）

按任务要求**没有改 `~/.dsh/profile`**。要启用时在 `~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-skill-evolve": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skill-evolve"`、`dsh.profile.bundles` 加 `dsh-skill-evolve`，`nub install --prefer-offline`，再 `~/.dsh/bin/dsh-all-restart.sh`。技能本体（`hermes-skill-evolution`）由 `install-skill.sh` 软链。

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

- 未注册进 `~/.dsh/profile`（任务要求不改）。
- 未跑真实 LLM 端到端进化（自检按任务要求不联网，只做 `--help` / dry-run / 参数校验 / stub 子进程）。真实 run 需要 `evalModel`/`optimizerModel` 与本机 auto-router 或自定义端点。
