# dsh-evalopt

把 EvalOpt（微软 AgentOpt 系列：用成对人类偏好演化开放式任务的评测器，本工作区 fork `xgx1/EvalOpt`，HEAD `ac8d3a0`）包成 DSH host 工具。

- **形态**：持久安装的 host 工具插件（`type: module` 的纯 ESM JS，无构建链、无运行时 npm 依赖）。`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，插进 profile roster 一个 `dsh-evalopt` 行即可。
- **后端**：默认指向本工作区的 `repos/skill-evolution/EvalOpt`（插件目录往上三层，`../../../repos/skill-evolution/EvalOpt`；可用配置 `repo` 覆盖）。除随包的薄适配脚本 `scripts/score.py` 外，其余工具直接 spawn 仓库自带的 `scripts/*.py`（`evolve.py` / `evaluate.py` / `mine.py` / `refine.py` / `trim.py`），不拷贝上游 Python 包。
- **工具**：`evalopt_score`、`evalopt_evolve`、`evalopt_evaluate`、`evalopt_mine_select`、`evalopt_mine_ingest`、`evalopt_refine`、`evalopt_trim`。

## 一次性环境准备

EvalOpt 依赖很轻（`requests>=2.31`、`numpy>=1.24`、`pillow>=10.0`；Python ≥3.10）。本机已建 venv：

```bash
uv venv ~/.dsh/venvs/evalopt
uv pip install --python ~/.dsh/venvs/evalopt/bin/python -r repos/skill-evolution/EvalOpt/requirements.txt pytest
```

插件的默认 `python` 取 `~/.dsh/venvs/evalopt/bin/python`（存在时；Windows 为 `Scripts/python.exe`），否则退回 `python3`。实际 venv 为 Python 3.13.15，已装 `requests 2.34.2`、`numpy 2.5.5`、`pillow 13.0.0`（另装 `pytest 9.2.0` 供上游测试）。

模型端点走 EvalOpt 自己的环境变量（`evalopt/llm.py`）：

| 环境变量 | 插件配置字段 | 默认 | 含义 |
|---|---|---|---|
| `EVALOPT_BASE_URL` | `baseUrl` | `https://api.openai.com/v1` | OpenAI 兼容端点（请求 POST `<base>/chat/completions`） |
| `EVALOPT_API_KEY` | `apiKey` | 回退 `OPENAI_API_KEY` | Bearer key |
| `EVALOPT_MODEL` | `model` | `gpt-4o` | evaluator 与演化 agent 的默认模型（spec 内 `model` / 脚本 `--model` 可覆盖） |
| `EVALOPT_MAX_CONCURRENCY` | `maxConcurrency` | `32` | 进程内并发信号量 |

子进程继承 `process.env`；插件配置里给了 `baseUrl` / `apiKey` / `model` / `maxConcurrency` 时覆盖对应环境变量。端点**必须支持** `response_format: {type: "json_schema", json_schema: {strict: true, ...}}`；候选或任务含图片时还需视觉输入。

## 七个工具

公共输出字段（全部 `additionalProperties: false`，对象根）：`command`、`ok`（退出码 0 且未超时）、`exitCode`（整数或 `null`）、`timedOut`、`stdout`、`stderr`、`truncated`、`text`（给模型看的可读文本：状态行 + stdout + stderr）。

### evalopt_score（单输出逐点打分）

EvalOpt 仓库没有单输出打分 CLI；本插件用随包 `scripts/score.py` 薄包装 `evalopt.evaluator.Evaluator`：
`Evaluator.load(spec)` → `sheet(task, cache_dir, task_images)` → `observe(task, sheet, candidate, cache_dir, task_images)` → `score(sheet, obs)` / `critique(sheet, obs, top)`，stdout 打一行 JSON。
参数经 stdin JSON 传给 `score.py`（避免命令行长度限制）：`{spec, task, candidate, task_images, cache_dir, top}`。

| 参数 | 必填 | 说明 |
|---|---|---|
| `spec` | 是 | evaluator spec JSON 路径（如 `configs/t2i_seed.json` 或演化产出的 `final.json`） |
| `task` | 是 | 任务文本 |
| `candidate` | 是 | `{content?: string, images?: string[]}`，至少给非空的 `content` 或 `images` 之一 |
| `taskImages` | 否 | 任务自带图片路径列表（如描述任务的输入图） |
| `cacheDir` | 否 | 缓存目录；省略则不缓存。sheet / observation 调用按请求体 sha256 缓存 |
| `top` | 否 | critique 返回的失分最多字段条数，默认 5 |
| `timeoutMs` | 否 | 本次超时（毫秒） |

额外输出字段：`spec`（解析后的绝对路径）、`score`（number 或 null）、`sheet`（object 或 null）、`observations`（object 或 null）、`critique`（数组或 null；每项 `{field, observed, best, cost, definition}`）、`critiqueText`（string 或 null）、`report`（string 或 null）。

`score.py` 失败退出码：spec 不存在 / payload 不合法 / 无法导入 evalopt = 2；端点拒绝凭据（`AuthError`，HTTP 401/403）= 3；模型调用或评分失败 = 1（stderr 中文原因；插件按正常 `ok:false` 结果返回，`text` 带 stderr）。

### evalopt_evolve（包装 `scripts/evolve.py`）

| 参数 | 对应脚本参数 | 说明 |
|---|---|---|
| `seed` / `pairs` / `out` | `--seed` / `--pairs` / `--out` | 必填；`out` 运行目录（`state.json` / `cache/` / `final.json`，重跑同一目录断点续跑） |
| `fit` / `check` / `confirm` | `--fit` / `--check` / `--confirm` | 默认 1500 / 1000 / 1500 对 |
| `steps` / `maxSteps` | `--steps` / `--max-steps` | 默认 12 / 4 |
| `noReweight` | `--no-reweight` | 布尔开关 |
| `priorValidations` | `--prior-validations` | 此前同一 CONFIRM 上的选择次数，默认 0 |
| `exclude` | `--exclude` | JSON 文件列表（每个是应排除 pair id 数组），作为 `--exclude` 的多个值一次传入 |
| `splitSeed` | `--split-seed` | 任务不相交切分种子，默认 `split` |
| `model` / `effort` | `--model` / `--effort` | 演化 agent 模型 / reasoning effort |
| `domain` | `--domain` | 输出类型，默认 `text-to-image` |
| `workers` | `--workers` | judge 并行度，默认 64 |
| `discover` | `--discover` | 每个 discover 方向的 screen 数（推荐 3）；0 用 correct 方向 |
| `resumeFrom` | `--resume-from` | 更早运行的 `state.json`，继承其 pool 与 screening 记录 |
| `timeoutMs` | — | 本次超时；重任务需调大 |

额外输出：`seed`、`pairs`、`out`（绝对路径）、`finalPath`（`out/final.json`）、`statePath`（`out/state.json`）、`finalExists`。

### evalopt_evaluate（包装 `scripts/evaluate.py`）

| 参数 | 对应脚本参数 | 说明 |
|---|---|---|
| `evaluators` | `--evaluator`（可多次） | 必填、≥1 项；第一个是基线 |
| `pairs` | `--pairs` | 留出集偏好对 JSONL |
| `cache` | `--cache` | 缓存目录 |
| `workers` | `--workers` | 默认 64 |
| `tie` | `--tie` | 平局权重，默认 0.0 |
| `timeoutMs` | — | 本次超时 |

额外输出：`evaluators`（绝对路径数组）、`pairs`、`cache`。对比指标（vote-weighted agreement / accuracy 与 input 聚类 bootstrap 区间）在 `stdout` / `text` 原文里。

### evalopt_mine_select / evalopt_mine_ingest（包装 `scripts/mine.py select|ingest`）

`evalopt_mine_select` 参数：`config`（`--config`，mining 配置 JSON）、`out`（`--out`，输出目录）、`workers`（`--workers`，默认 32）、`timeoutMs`。额外输出：`config`、`out`、`questionsPath`（`out/annotation/questions.jsonl`）、`keyPath`（`out/annotation/key.json`）。

`evalopt_mine_ingest` 参数：`out`（`--out`，select 的输出目录）、`answers`（`--answers`，标注答案 JSONL）、`raters`（`--raters`，默认 2）、`timeoutMs`。额外输出：`out`、`answers`、`pairsPath`（`out/pairs.jsonl`）、`needsAdjudicationPath`（`out/annotation/needs_adjudication.jsonl`）。

### evalopt_refine（包装 `scripts/refine.py`）

参数：`inputs`（`--inputs`，输入 JSONL）、`out`（`--out`，输出 JSONL）、`cache`（`--cache`，必填）、`evaluator`（`--evaluator`，省略则无 critique 的基线改写）、`model`、`effort`、`domain`（默认 `text`）、`top`（默认 5）、`sameLength`（`--same-length` 布尔开关）、`workers`（默认 32）、`timeoutMs`。额外输出：`inputs`、`out`、`cache`（绝对路径）。

### evalopt_trim（包装 `scripts/trim.py`）

参数：`evaluator`（`--evaluator`，如某次 run 的 `final.json`）、`out`（`--out`）、`timeoutMs`。额外输出：`evaluator`、`out`（绝对路径）。stdout 原文给 groups / questions / rules 数量摘要。

## 行为约定

- **路径**：所有路径参数按**会话工作目录**（`ctx.workingDirectory.ensure(exec.agent, exec.signal)`，取不到退回进程 cwd）解析为绝对路径，并展开 `~`（EvalOpt 脚本自身用 `Path(...)` 不 expanduser）。数据文件（pairs / inputs JSONL）**内容里**引用的图片等路径由脚本按子进程 cwd（= 会话工作目录）读取，插件不改写文件内容。
- **子进程**：`spawn(python, [script, ...argv])`，不经过 shell；`PYTHONIOENCODING=utf-8`、`PYTHONDONTWRITEBYTECODE=1`（不往仓库里落 `__pycache__`）；`score.py` 额外经 stdin 收 payload。
- **超时**：默认 `timeoutMs` 300000（5 分钟），单次 `timeoutMs` 覆盖、上限 `maxTimeoutMs` 3600000（1 小时）；到点 `SIGKILL` 并返回 `timedOut: true`（`text` 首行写明超时毫秒数）。
- **取消**：`exec.signal` 触发时 `SIGKILL` 子进程，并以 `name === 'AbortError'` 的 Error 结束。
- **输出截断**：单路 stdout / stderr 超过 `maxOutputBytes`（默认 262144）时保留头尾并置 `truncated: true`。
- **错误可读**：脚本非零退出、参数不合法文件缺失等按正常结果返回 `ok: false` + 退出码 + stderr 原文进 `text`；工具参数不合法抛中文 Error；python 或脚本不存在返回可读 stderr（`无法启动 ...` / `脚本不存在：...`），`exitCode: null`。
- **写路径**：`evalopt_evolve` / `evalopt_mine_select` / `evalopt_mine_ingest` / `evalopt_refine` / `evalopt_trim` 会按参数写 `out` / `cache`（脚本自己创建目录）；插件不额外校验或限制写路径（与上游脚本一致）。

## 配置

在 profile 的 `cordis.patch.yml` / `cordis.patch.toml` 里覆盖 `id: dsh-evalopt` 行的 `config`（示例见 `cordis.patch.yml` 注释）；非法值在插件装载期就抛错。

| 字段 | 默认 | 含义 |
|---|---|---|
| `python` | `~/.dsh/venvs/evalopt/bin/python`（存在时）否则 `python3` | 跑脚本的解释器；支持 `~` |
| `repo` | `../../../repos/skill-evolution/EvalOpt`（相对插件目录） | EvalOpt 仓库根；支持 `~` 与相对路径 |
| `timeoutMs` | `300000` | 默认单次超时（毫秒） |
| `maxTimeoutMs` | `3600000` | 单次调用 `timeoutMs` 上限 |
| `maxOutputBytes` | `262144` | 单路 stdout / stderr 上限 |
| `baseUrl` | —（不设则沿用进程环境） | 写入 `EVALOPT_BASE_URL` |
| `apiKey` | — | 写入 `EVALOPT_API_KEY`（不会出现在输出里） |
| `model` | — | 写入 `EVALOPT_MODEL` |
| `maxConcurrency` | — | 写入 `EVALOPT_MAX_CONCURRENCY`（正整数） |

## 安装进 profile（已安装）

已完成：`~/.dsh/profiles/web/package.json` 的 `dependencies` 含 `"dsh-evalopt": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-evalopt"`，`dsh.profile.bundles` 含 `"dsh-evalopt"`；`dsh --profile web --dump-config` 可见 `dsh-evalopt` 行且当前**没有 `config` 覆盖**（全部用插件默认值），会话工具清单已含 7 个 `evalopt_*` 工具。换机或重装步骤：

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-evalopt": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-evalopt"`，`dsh.profile.bundles` 里加 `"dsh-evalopt"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. 重启 web 实例（`~/.dsh/bin/dsh-all-restart.sh`）；之后新会话能看到 7 个 `evalopt_*` 工具。

## 自检与实测

### `node tests/selftest.mjs`（在插件目录下跑，退出码 0，全程不联网）

覆盖：7 个工具注册与 schema 形状；仓库 5 个脚本与随包 `score.py` 的 `--help`（同时验证 venv 依赖与 CLI 兼容）；起本地假 OpenAI 兼容端点（`http://127.0.0.1:<随机端口>/v1`，按请求里的 strict JSON schema 回合法 JSON）跑通 `evalopt_score`：首个调用 sheet + observe 共 2 次请求、检查 `Authorization: Bearer selftest-key` / `model: selftest-model` / `response_format.json_schema.strict === true`、返回 `score: 1.5`、`sheet: {category: "summary"}`、`observations: {completeness: "2", clarity: "high"}`、`critique: []`；同一参数第二次调用命中缓存请求数不变（仍 2）；换弱候选 `score: 0.5` 且 critique 指出 `completeness: observed 1, best 2, cost 1`、总请求 3；`evalopt_trim` 相对路径成功写出 `trimmed.json`（1 group / 2 questions / 2 rules）；7 个工具各自错路径返回 `ok: false` 且 stderr 可读；`timeoutMs: 1` 触发 `timedOut: true`；`AbortSignal` 取消得到 `AbortError`；参数校验与配置校验文案。

实际输出：

```text
dsh-evalopt selftest 通过：7 个工具 + 假端点 score + trim + 错路径/超时/取消/参数校验
```

### DSH JSON Schema 子集校验（一次性脚本，未入库）

用 `deepseek-harness/packages/core/tools/lib/index.js` 的 `assertSupportedJsonSchema` / `assertObjectJsonSchema` 校验 7 个工具的 `parameters` 与 `output.schema`，并用 `validateJsonSchemaValue` 校验真实的 `evalopt_trim` 成功/失败返回值：

```text
schemas OK for 7 tools
trim output validates; ok=true, out=/mnt/Storage/tmp/dsh-evalopt-schema-ZApm6J/trimmed.json
render blocks: 1 text
trim failure output validates; ok=false
```

### EvalOpt 上游离线测试（在 /tmp 拷贝里跑，不写仓库）

```text
$ ~/.dsh/venvs/evalopt/bin/python -m pytest -q -p no:cacheprovider   # cd <repo 临时拷贝>
48 passed in 5.27s
```

## 已知限制与未验证项

- **已装进 profile 并加载，但配置仍是默认值**：`dsh --profile web --dump-config` 可见 `dsh-evalopt` 行（无 `config` 覆盖），当前会话工具清单已含 7 个 `evalopt_*` 工具；profile 里尚未指定模型端点（`baseUrl` / `model` / `apiKey` / `maxConcurrency` 均未设），真实模型调用未实测。
- **没调用真实 LLM**：本机 OpenAI 兼容端点是否支持 `response_format` 的 strict `json_schema`（以及视觉输入）未实测；`evalopt_score` / `evolve` / `refine` 都依赖它。端点不支持时脚本会返回 HTTP 400/401 的 stderr 原文。
- **重任务同步等待**：`evalopt_evolve` / `evalopt_mine_select` / `evalopt_refine` 是离线重活（默认数千对、海量调用、可能多小时），当前实现是同步子进程等待——默认 300s 会超时。需要时在 profile config 调大 `timeoutMs` / `maxTimeoutMs`，或直接在会话外跑仓库脚本。没有实现 DSH 后台 job 提交。
- **数据文件内的相对路径**：由脚本按子进程 cwd（= 会话工作目录）读取，不相对 pairs/inputs JSONL 文件所在目录；插件只解析 CLI 路径参数与 `candidate.images` / `taskImages`。
- **上游输出格式**：`evaluate.py` / `refine.py` / `mine.py` / `trim.py` 的 stdout 只原样进 `text`，不做结构化解析；`evalopt_score` 的 JSON 契约来自随包 `score.py`。上游若改脚本参数或输出，需同步更新插件。
- **`trim` 命名假设**：`Evaluator.trimmed()` 把 `g_` 开头的 group 当演化新增组、其余当种子组；`evalopt_trim` 原样调用，未作改写。
- **安全边界**：`evalopt_mine_select` 的 mining 配置可指定任意 Python callable（上游行为），插件原样传递；写路径不受插件限制。
- **API key**：`config.apiKey` 只进子进程环境变量，不出现在工具输出；但子进程 `ps` 环境可被同用户读取（与直接设环境变量一致）。

## 来源与版本

- `repos/skill-evolution/EvalOpt`：fork `xgx1/EvalOpt`，HEAD `ac8d3a0`，上游 `microsoft/EvalOpt`，MIT，Python ≥3.10。
- 插件随包只有 `scripts/score.py`（单输出打分适配器）、`tests/selftest.mjs` 与文档/配置，不拷贝上游 `evalopt/` 包，避免副本漂移；`config.repo` 可指向任意 EvalOpt checkout。
