# skills-vote

DSH 技能分组仓：**skills-vote**（只收本地检索技能 `skills-vote-local`，托管云版 `skills-vote` 未收入）。

- **上游**：https://github.com/MemTensor/skills-vote （MIT；本机对应 fork `xgx1/skills-vote`，基线 HEAD `55ea783`，2026-07-08）
- **结构**：组树保持上游目录形状，技能放在 `integration/skills/skills-vote-local/`（上游同路径），
  由 `dsh-extensions/install-skill.sh` 软链进 `~/.dsh/skills/skills-vote-local`。
- **本地改动**：技能正文与 `scripts/` 原样复制自上游，未改；只新增本说明与组根 `.gitignore`。

## 可写副本与运行时状态

`skills-vote-local` 的脚本用 `Path(__file__).resolve().parents[1]` 当技能根，会读写：

- `configs/config.yaml` —— 运行时配置（默认模板见 `configs/config.yaml.example`）
- `.skills/` —— `agentic_search` 模式同步的技能别名软链命名空间
- `scripts/__pycache__/` —— `uv run` 导入 `scripts/*.py` 产生的字节码

该技能以本组树（`dsh-extensions/skills/skills-vote/...`）作为**可写副本**：
路径解析经 `~/.dsh/skills/skills-vote-local` 软链后落在本目录，**不会**写进只读源仓
`repos/skill-evolution/skills-vote`（MyAI submodule）。上述运行时状态由组根 `.gitignore` 排除，不入库。

当前 `configs/config.yaml`（本机已生成，不入库）：`routing.mode: main_single_pass`、
`retrieval.method: agentic_search`、`retrieval_context.mode: recommend_plus_skill_md`、
`skill_library.include: ['~/.dsh/skills/**/SKILL.md']`。
DSH 没有自动调度 `docs/handoff.md` 给子 agent 的钩子，所以先用 `main_single_pass`；
若要 `subagent_multi_pass`，改 `routing.mode` 并由主 agent 按 `docs/handoff.md` 手动委派。

## 用法（在技能根目录执行）

```bash
cd ~/.dsh/skills/skills-vote-local
uv run -qq scripts/check_env.py                              # 环境自检
uv run -qq scripts/route_prompt.py --role main               # 同步 .skills/ 并渲染检索提示词
find -H ./.skills/* -name 'SKILL.md' -exec grep -nIiF '<关键词>' {} +   # agentic_search 本地检索
```

`vector_search` 模式另需 Chroma + OpenAI 兼容 embedding（见 `docs/config-schema.md`），本机未配置。

## 与上游的差异

1. 仅收入 `integration/skills/skills-vote-local/`，未收入云托管版 `integration/skills/skills-vote/` 与库/基准代码。
2. 新增组根 `.gitignore`：排除 `.skills/`、`configs/config.yaml`、`__pycache__/` 等运行时状态。
3. 新增本文件 `README.dsh-local.md`。
4. 本机已生成 `configs/config.yaml`（被 `.gitignore` 排除，不随仓提交）。
