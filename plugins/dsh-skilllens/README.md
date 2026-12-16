# dsh-skilllens

把 Microsoft SkillLens（`repos/skill-evolution/SkillLens`，fork `xgx1/SkillLens`，HEAD `471e833`）的
技能抽取 CLI 与一个 `SKILL.md` 导出适配器包成 DSH host 工具：

- `skilllens_extract`：包装 `python -m skilllens extract`，从经验池/轨迹 JSON 用 LLM tool-calling 提炼技能，产出 `skill_set.json`。
- `skilllens_export`：把 `skill_set.json` 的 `skills[]` 写成 DSH / Agent Skills 目录结构（`<outDir>/<name>/SKILL.md` + `references/` + `scripts/`）。**只落盘，不自动启用、不写 `~/.dsh/skills` 或 profile。**

- **形态**：持久安装的 host 工具插件（`type: module` 的纯 ESM JS，无构建链、无运行时依赖）。
  `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，插进 profile roster 一个 `dsh-skilllens` 行即可。
- **子进程**：直接 `spawn`，不经过 shell。`skilllens_extract` 用配置的 Python（默认独立 venv
  `~/.dsh/venvs/skilllens/bin/python`）跑 `-m skilllens extract`，`PYTHONPATH` 指向只读的 SkillLens 仓库根，
  不在子模块里写安装产物（不执行 `pip install -e .`）。
- **返回形状**：统一 `{ command, ok, exitCode, timedOut, stdout, stderr, truncated, text, … }`；
  `text` 是给模型看的可读文本（状态行 + stdout + stderr + 结果摘要）。`output.schema` 为对象根、`additionalProperties: false`。

## 环境准备（本机已做；profile 只挂 bundle，无 config 覆盖）

SkillLens 核心依赖只有 5 个（`openai`、`pydantic`、`pyyaml`、`tenacity`、`python-dotenv`），抽取不需要基准 extras / Docker / GPU：

```bash
uv venv ~/.dsh/venvs/skilllens
uv pip install --python ~/.dsh/venvs/skilllens/bin/python \
  'openai>=1.0' 'pydantic>=2.0' 'pyyaml>=6.0' 'tenacity>=8.0' 'python-dotenv>=1.0'
PYTHONPATH=/mnt/Storage/projects-legacy/MyAI/repos/skill-evolution/SkillLens \
  ~/.dsh/venvs/skilllens/bin/python -m skilllens --help   # 列出 extract/convert/infer
```

插件默认 `python` = `~/.dsh/venvs/skilllens/bin/python`、`repo` = 插件目录向上三层的
`repos/skill-evolution/SkillLens`、`model` = `auto`、`baseUrl` = `http://127.0.0.1:10003/v1`（本机 API 池 auto-router）；可在 profile 里覆盖（见 `cordis.patch.yml` 注释）。当前 profile 只通过 `dependencies` / `bundles` 挂载 `dsh-skilllens`，没有 config 覆盖，生效值就是以上默认值。

## skilllens_extract

参数名与语义对照仓库真实 CLI（`skilllens/cli/extract.py` 的 `_add_extract_args` + `--set KEY=VALUE` 覆盖 `skilllens/config.py` 的嵌套配置）：

| 工具参数 | 对应 CLI / config | 默认 | 说明 |
|---|---|---|---|
| `input`（必填） | `-i PATH` | — | 经验池/轨迹 JSON 文件或目录。文件可以是 `{trajectories:[...]}`、顶层 Trajectory 数组、或单条 Trajectory（generic 字段 `id/task_name/agent/steps[{role,content,tool_calls?,observation?}]/final_answer/reward/outcome/benchmark/task_id/metadata`）；单文件还会自动探测 ATIF / mini-swe-agent / SpreadsheetBench。 |
| `outputDir` | `-o PATH` | 会话 cwd 下 `output/` | 实际产物 `<outputDir>/<benchmark>/<run_name>/skill_set.json`（`benchmark` 用 CLI 默认 `swebench`，日志里会给出真实 `runDir`）。 |
| `model` | `--set llm.model=…` | 插件配置 `model`（默认 `auto`，API 池 `auto-router`）；后台低并发可传 `auto-bg` | 抽取模型名；单次参数覆盖默认。 |
| `baseUrl` | `--set llm.base_url=…` | 插件配置 `baseUrl`（默认 `http://127.0.0.1:10003/v1`） | OpenAI 兼容端点；工具始终显式传 `--set`（优先于环境 `LLM_MODEL` / `OPENAI_BASE_URL`）。API key 为空时 SkillLens 客户端用占位 `EMPTY`，本机路由不校验入站 `Authorization`。 |
| `apiStyle` | `--set llm.api_style=…` | `chat` | `chat`（Chat Completions，本机多数路由）或 `responses`（/responses）。工具始终显式传，覆盖 SkillLens 默认的 responses。 |
| `method` | `--set extraction.method=…` | `parallel` | `parallel`（论文主方法）或 `sequential`。**上游 471e833 的 sequential 路径读取不存在的 `extraction.snapshot_interval` 会 AttributeError**（只读子模块未改），建议只用 parallel。 |
| `maxSkills` | `--set extraction.max_skills=N` | CLI 默认 `1` | 正整数（≥1），最多产出多少技能。 |
| `maxTrajectories` | `--max-trajectories N` | `0`（全部） | 非负整数，限制参与抽取的轨迹数。 |
| `timeoutMs` | 插件超时 | 配置 `timeoutMs`（600000） | 上限 `maxTimeoutMs`（3600000）；到点 SIGKILL 并置 `timedOut: true`。 |

工具固定附加 `--set llm.provider=vllm`（源码里 `vllm` 与 `openai` 走同一个 `AsyncOpenAI`，只是允许自定义 `base_url`；`azure`/`gemini` 未暴露）。模型需支持 OpenAI 风格 tool calling。

执行后：从日志（logging 走 stderr）解析 `Run directory: …` 与 `Skill set saved to …`；成功时读取 `skill_set.json`，返回：

- `runDir` / `skillSetPath`：绝对路径（失败为 `null`）。
- `skills`：`[{ name, description, bodyChars, references, scripts }]`（读/解析失败为 `null`，原因进 `parseError`）。
- 失败时按正常结果返回 `ok: false` + `exitCode` + 原文进 `text`；参数不合法抛带中文说明的 Error；`python` 起不来返回 `exitCode: null` 并写明 `无法启动 <python>：…`。

输出 `skill_set.json` 的 schema（`skilllens/schema/skill.py`）：`skills[].{name, description, body, references[{filename,content}], scripts[{filename,content}], source_trajectories}`，外加 `extractor_model / extraction_method / extraction_config / created_at / metadata`。

## skilllens_export

| 工具参数 | 说明 |
|---|---|
| `skillSet`（必填） | `skill_set.json` 路径（相对路径按会话工作目录解析）。 |
| `outDir` | 导出目录；省略时默认 `<skillSet 所在目录>/<文件名>-skills`（如 `skill_set-skills/`）。 |
| `timeoutMs` | 同 extract 的超时约定（导出脚本是 stdlib-only Python）。 |

导出结构（适配 DSH / Agent Skills 标准，仓库本身没有 SKILL.md 导出器）：

```
<outDir>/<name>/SKILL.md              # YAML frontmatter: name + description（JSON 双引号标量，安全转义），空格 + body
<outDir>/<name>/references/<filename> # 仅当 references 非空
<outDir>/<name>/scripts/<filename>    # 仅当 scripts 非空
```

行为与安全约束（`scripts/export_skills.py`，仅用 Python 标准库）：

- `name` 校验：必须匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$` 且 ≤64 字符；`description` 非空且 ≤1024 字符；同一 `skills` 里不允许重名。
- `references[].filename` / `scripts[].filename`：禁止绝对路径、反斜杠、空段、`..`；同一列表内禁止重名；写入前 `resolve()` 校验仍在技能目录内。
- 目标技能目录或目标文件是**软链接**时直接拒绝（避免经由 `~/.dsh/skills` 之类软链写穿到别处）；目标为普通目录时覆盖同名文件并把该项标 `overwritten: true`，不删除目录里无关文件。
- stdout 只打印一个 JSON 摘要，工具解析成结构化 `exported: [{ name, dir, skillMd, references[], scripts[], overwritten }]`，并附带 `outDir` / `skillSet` 绝对路径。失败 `ok: false`、`exported: null`，错误原文进 `stderr` / `text`。
- **不自动启用**：产物需人工审阅后再拷/软链到项目 `.dsh/skills/` 或技能仓；工具不写 `~/.dsh/skills`。

## 配置

在 profile 的 `cordis.patch.yml` / `cordis.patch.toml` 里覆盖 `id: dsh-skilllens` 行的 `config`（见 `cordis.patch.yml` 注释）；非法值在插件装载时就抛错。

| 字段 | 默认 | 含义 |
|---|---|---|
| `python` | `~/.dsh/venvs/skilllens/bin/python` | 跑 SkillLens CLI 与导出脚本的解释器（插件展开 `~`）。 |
| `repo` | 插件目录向上三层 + `repos/skill-evolution/SkillLens` | SkillLens 仓库根；作为 `PYTHONPATH` 传给子进程。 |
| `model` | `auto` | 默认抽取模型；工具 `model` 参数可单次覆盖。 |
| `baseUrl` | `http://127.0.0.1:10003/v1` | 默认 OpenAI 兼容端点（本机 API 池 auto-router）；工具 `baseUrl` 参数可单次覆盖。 |
| `timeoutMs` | `600000` | 默认单次超时（毫秒）。 |
| `maxTimeoutMs` | `3600000` | 单次调用 `timeoutMs` 的上限。 |
| `maxOutputBytes` | `262144` | 单路 stdout/stderr 输出上限；超过保留头尾并置 `truncated: true`。 |

### 模型配置链路（本机 auto-router）

- 插件把工具参数与配置映射成 `--set llm.model=…`、`--set llm.base_url=…`、`--set llm.api_style=…`、`--set llm.provider=vllm`，并在每次 `skilllens_extract` 都显式传 `llm.model` / `llm.base_url`（解析顺序：单次工具参数 > profile 配置 `model`/`baseUrl` > 插件默认 `auto` / `http://127.0.0.1:10003/v1`）。SkillLens 自身优先级是 CLI `--set` > 环境变量 > YAML > 默认值；由于插件始终显式 `--set`，环境里的 `LLM_MODEL` / `OPENAI_BASE_URL` 不再改变默认路由（要改就在 profile 覆盖 `model`/`baseUrl`）。仓库根 `.env`（当前不存在）由 `load_dotenv(..., override=False)` 读取。
- **本机 auto-router**（`http://127.0.0.1:10003/v1`）只实现 `POST .../chat/completions` 与 `GET /v1/models`（不实现 `/v1/responses`），模型 ID 为 `auto` / `auto-bg`；入站请求不校验 `Authorization`，转发时换用池内 key。`apiStyle` 必须保持默认 `chat`。
- **当前默认**：dsh-web 进程环境没有 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `LLM_MODEL`；插件默认已改为 `model=auto`、`baseUrl=http://127.0.0.1:10003/v1`、`apiStyle=chat`、`method=parallel`、`provider=vllm`。API key 为空时 `openai_client.py` 构造 `AsyncOpenAI` 使用占位 `EMPTY`（`api_key or "EMPTY"`），因此不需要设置 `OPENAI_API_KEY`。真实 LLM 抽取尚未实跑（未发真实模型请求）。
- **loopback 代理**：dsh-web 进程环境带 `all_proxy=socks5` 且 skilllens venv 未装 `socksio`，httpx2 会在构造 `AsyncOpenAI` 时抛 `ImportError`；插件对 loopback `baseUrl`（`127.0.0.1` / `localhost` / `::1`）在抽取子进程 env 里清空 `all_proxy`/`ALL_PROXY`/`http_proxy`/`HTTP_PROXY`/`https_proxy`/`HTTPS_PROXY` 并设 `NO_PROXY=localhost,127.0.0.1,::1`（只影响 `skilllens_extract` 子进程）。

## 安装进 profile（已安装）

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-skilllens": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skilllens"`，`dsh.profile.bundles` 加 `"dsh-skilllens"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. 重启 web 实例（`~/.dsh/bin/dsh-all-restart.sh`）；之后新会话能看到 `skilllens_extract` / `skilllens_export`。

当前已安装并加载：`dsh --profile web --dump-config` 里 `dsh-skilllens` 行没有 config 覆盖；本会话工具清单可见 `skilllens_extract` / `skilllens_export`，本地 export 端到端已实测通过（见下）。

## 自检

### `node tests/selftest.mjs`（在插件目录下跑，退出码 0；不联网、不调 LLM）

覆盖：两个工具注册与 schema 形状；真实 CLI `--help`（`python -m skilllens --help` 列出 extract/convert/infer，`extract --help` 有 `--max-trajectories`/`--set`，导出脚本 `--help`）；`skilllens_extract` 错路径（退出码 1、stderr 含 `Input path does not exist`，不触发 LLM）与全量参数被 argparse 接受；参数校验文案；`skilllens_export` 端到端（默认/显式 outDir、frontmatter 转义、references/scripts、覆盖标记）、不存在文件、非法技能名与文件名路径穿越拒绝、软链接目标拒绝且不碰被指向文件；假 python 包装脚本测 `timeoutMs` 超时与 `AbortSignal` 取消得到 `AbortError`；装载期配置校验。

实际结果：

```text
dsh-skilllens selftest 通过：两个工具 + CLI --help + 错路径/参数校验 + export 端到端/防穿越/防软链 + 超时/取消 + 配置校验
```

### 语法与 schema 校验

`node --check index.js` 与 `node --check tests/selftest.mjs` 通过。

## 已知限制与风险

- **已在真实 profile 装载**：`~/.dsh/profiles/web/package.json` 的 `dependencies` / `dsh.profile.bundles` 均含 `dsh-skilllens`；`dsh --profile web --dump-config` 显示未覆盖任何配置，生效值为上表默认值。
- **未做真实 LLM 抽取验收**：尚未调真实模型；需模型端点支持 OpenAI tool calling，且抽取会消耗多轮调用。输入格式用 docs 里的 generic Trajectory；DSH 会话导出成经验池仍需另写转换器。离线验证：错路径与空轨迹在发请求前退出并给出可读错误；非法 JSON 由上游 `json.load` 抛 JSONDecodeError（退出码 1、不触发 LLM，traceback 原文进 stderr，插件包成 `ok: false`）。
- **`sequential` 上游缺陷**：`skilllens/cli/extract.py:127` 访问 `cfg.extraction.snapshot_interval`，但 `ExtractionConfig` 没有该字段（pydantic 忽略未知键），会 AttributeError；插件只读子模块未打补丁，默认 `parallel`。
- **`provider` 固定 `vllm`**：`azure`（Managed Identity）与 `gemini` 未暴露；`openai`/`vllm` 在 `openai_client.py` 都走同一个 `AsyncOpenAI`（`api_key` 为空时回退 `EMPTY`），本机 auto-router 不校验入站 key，所以无需 `OPENAI_API_KEY`。
- **默认 benchmark=`swebench`**：来自 SkillLens `InputConfig` 默认值，只影响输出子目录名；`runDir`/`skillSetPath` 从日志解析，不受影响。
- **导出会覆盖同名文件**：目标为普通目录时覆盖 `SKILL.md` 与同名 references/scripts 文件；不删除目录里其他文件；软链接目标一律拒绝。
- **子模块为 sparse 部分克隆**：只检出 `skilllens/ scripts/ configs/ data/meta_skills/`；基准 extras 未装，`infer`/`convert` 不在本插件范围。
