# dsh-skillevaluator

把 NVIDIA [SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator) CLI（`uv tool install skillevaluator`，已装 1.5.0）包成 DSH host 工具，附一份 DSH 的 harness profile（`profiles/dsh.yaml`）。子进程直接调 `skillevaluator`，不经 shell；全部离线可用（Tier1 不需 API key）。

## 工具

| 工具 | 包装的 CLI | 参数 |
|---|---|---|
| `skill_harness_check` | `skillevaluator harness-check <path> --harness dsh --harness-profiles <plugin>/profiles [-v]` | `path`, `verbose?`, `timeoutMs?` |
| `skill_quality_check` | `skillevaluator quality-check <path> -r cli [--min-score N]` | `path`, `minScore?`, `timeoutMs?` |
| `skill_tier1` | `skillevaluator tier1 <path> --no-llm -r cli` | `path`, `timeoutMs?` |
| `skill_tier2` | `skillevaluator tier2 <path> -r cli [--catalog FILE]` | `path`, `catalog?`, `timeoutMs?` |

配置（`resolveConfig`）：`binary`（默认 `skillevaluator`）、`profilesDir`（默认插件内 `profiles/`）、`timeoutMs`（300000）、`maxTimeoutMs`（600000）、`maxOutputBytes`（262144）。

## 验证记录（2026-12-16）

- `node --check index.js` 通过；`dsh --profile web --dump-config` 中该插件行无 `config`，即全部取 `resolveConfig` 默认值。
- `skillevaluator harness-check <技能目录> --harness dsh --harness-profiles ./profiles`：`tdd`、`skills-vote-local`、`darwin-skill` 均退出 0、`✓ dsh loads`。
- `skillevaluator quality-check <技能目录> -r cli` 退出 0（darwin-skill 82.2/B、skills-vote-local 80.8/B）；加 `--min-score 90` 退出 1（插件回报 `ok=false`）。
- `skillevaluator tier1 <技能目录> --no-llm -r cli` 参数被 v1.5.0 接受，但本机停在 `[3/11] security`：SkillSpector 由 `uv tool run --from .../skillspector-2.13.7-py3-none-any.whl` 拉起，需联网下载依赖（如 botocore 16.8MiB），本机网络未完成下载，240s 超时（exit 124）。首次运行已自动把 gitleaks 8.30.0 装到 `~/.local/share/skillevaluator/runtimes/gitleaks/8.30.0/`。
- `skillevaluator tier2 <技能目录> -r cli` 参数被 v1.5.0 接受，但本机不可用：① 目标是符号链接时直接 exit 2（`Tier 2 target root is a symlink or reparse point`），受管技能 `~/.dsh/skills/<name>` 都是软链，需传真实路径；② 真实路径上因未配置 embedding provider 且 uv tool 环境缺 `openai` 包，退出 1（`The 'openai' package is required for similarity checks`）。
- `dsh.yaml` 规则只覆盖 3 条通用 frontmatter 规则（缺 frontmatter、重复键、tab 缩进）；实测缺 `name`/`description`、非字符串 description、非法技能名、YAML 语法坏掉（例：库内 `add-data` 的描述含未加引号的冒号）都会报 `loads`，但 DSH 源码会把这些技能丢弃，规则待补。BOM 在本机不会导致丢弃（DSH 读取经 TextDecoder 默认去 BOM）。`roots` 已按 `discover.ts` 补上 `.agents/skills` / `~/.agents/skills`。`verified` 记录为 0.3.0-rc.1 源码检视，不是行为 canary。

## 安装进 profile

在 `~/.dsh/profiles/web/package.json` 的 dependencies 加 `"dsh-skillevaluator": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skillevaluator"`，并把 `dsh-skillevaluator` 加进 `dsh.profile.bundles`（或直接把包 link 后 `nub install`），重启 `~/.dsh/bin/dsh-all-restart.sh`。前置条件：`~/.local/bin/skillevaluator` 已在 PATH（`uv tool install skillevaluator`）。

## 来源

- 调研：[docs/skill-evolution/SkillEvaluator.md](/mnt/Storage/projects-legacy/MyAI/docs/skill-evolution/SkillEvaluator.md)；fork `repos/skill-evolution/SkillEvaluator`。
- SkillEvaluator 本身的仓库内 skill `skills/skillevaluator/SKILL.md` 未随包复制；需要时按调研文档软链/复制。
