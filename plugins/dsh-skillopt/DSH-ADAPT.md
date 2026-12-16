# dsh-skillopt — DSH 适配说明

源：`repos/skill-evolution/SkillOpt/plugins/dsh`（fork `xgx1/SkillOpt`，上游提交后我们的 fork 新增 `35f6f43 feat(sleep): DSH (DeepSeek Harness) transcript source + AGENTS.md memory target` 并已推送）。本目录是它的副本 + 下列本地改动。

## 本地改动

1. `src/index.js`：`Config.source` 联合类型和 `skillopt_harvest` 的工具参数描述加入 `dsh`（上游主代码已加源，但插件 schema 还没列）。
2. `scripts/sleep.py`：引擎查找候选增加 `HERE/../../../../repos/skill-evolution/SkillOpt`（本机 MyAI 布局），脚本可直接跑 `SKILLOPT_SLEEP_REPO` / 本仓源码，不用另装 CLI。

## fork 侧改动（SkillOpt 仓库 35f6f43）

- 新增 `skillopt_sleep/harvest_dsh.py`：读 `~/.dsh/sessions/<项目 slug>/<session-id>/session.v4.jsonl.zstd`（zstd 单帧 JSONL；首行 session header，后面 Event envelope），只保留用户消息、助手文本/工具名和写入文件名，不拷 reasoning、工具输出和 provider 请求头；`--source dsh` / `--dsh-home` 可指定。
- `harvest_sources.py` 注册 `dsh` 源；`config.py` 增 `dsh_home`；`__main__.py` 增 `--dsh-home`、`--memory-file CLAUDE.md|AGENTS.md`；`cycle.py`/`staging.py` 支持按项目记忆文件 `AGENTS.md` 暂存/采纳（不再只认 `CLAUDE.md`）。
- 实测（2026-12-16，本机只读样本）：`harvest_dsh('~/.dsh/sessions', scope='invoked', limit=3)` 返回 3 个 `SessionDigest`，字段含 user_prompts / assistant_finals / project 等。

## 工具（原样 7 个）

`skillopt_status`、`skillopt_dry_run`、`skillopt_run`、`skillopt_adopt`、`skillopt_harvest`、`skillopt_schedule`、`skillopt_unschedule`；参数 `project / source / backend / model / maxTasks / progress / preferences / output / hour / minute / json`（见 `src/index.js`）。

## 状态与未验证

- **已装并加载**：`~/.dsh/profiles/web/package.json` 已 link 本目录并列入 `bundles`；`cordis.patch.toml` 覆盖 `pythonCmd = "/home/sx/.dsh/venvs/skillopt/bin/python"`、`source = "dsh"`；`dsh --profile web --dump-config` 显示该插件条目，7 个 `skillopt_*` 工具已在会话工具清单中（`skillopt_status` 实测通过）。
- **venv 已备**：`~/.dsh/venvs/skillopt`（uv 0.12.5 创建，Python 3.12.14，无 pip，`include-system-site-packages=false`）；editable 安装本 fork（skillopt 0.2.0 @ `35f6f43`）；核心依赖齐全（openai 3.70.0 / pyyaml 6.0.5 / numpy 2.5.5 / openpyxl 3.1.5 / azure-identity 1.27.1 / azure-core 1.41.0 / httpx 0.29.0），`uv pip check` 通过；`bin/skillopt-sleep`、`skillopt-train`、`skillopt-eval` 可用。管理依赖用 `uv pip --python ~/.dsh/venvs/skillopt/bin/python ...`（无 pip）。
- **仍未验证**：真实 backend 尚未实跑（`azure_openai` / `openai_compatible` / `claude` 等）；可选 extras 未装（`claude-agent-sdk`、`vllm`、`json_repair`、`gradio` 等），对应 backend/WebUI 未验证。`--backend mock` 可离线自检；`--backend azure_openai` 可通过 `AZURE_OPENAI_AUTH_MODE=openai_compatible` 接 OpenAI 兼容端点；`harvest_dsh` 读 `.jsonl.zstd` 时未装 `zstandard`，回退到 `zstd` CLI。
- 原版 README（上游）见 `README.md` / `README.zh.md`。
