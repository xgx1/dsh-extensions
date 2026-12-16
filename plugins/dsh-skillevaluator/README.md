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
- `dsh.yaml` 现有 5 条规则（见下节规则表）：3 条通用 frontmatter 规则（缺 frontmatter、重复键、tab 缩进）+ 2 条 DSH 必需字段规则（`DSH-NAME-MISSING`、`DSH-DESC-MISSING`）。实测（2026-12-16，夹具 `~/.dsh/tmp/rules-b4`）：缺 `name`、缺 `description`、空 `description`、非字符串 `description` 均判 `✗ dsh NOT LOADED`；合法夹具与真实技能 `~/.dsh/skills/hermes-skill-evolution`、`~/.dsh/skills/skills-vote-local` 均 `✓ dsh loads`、未误报。仍报 `loads` 的残留缺口：空 `name`（SkillEvaluator v1.5.0 只提供 `name_missing`，无 `name_empty`/`name_type` fact）、非法技能名、YAML 语法坏掉（例：库内 `add-data` 的描述含未加引号的冒号）。`effect` 只允许 `advisory`/`degraded`/`not_loaded`（没有 `error` 级），`not_loaded` 即最严；`harness-check` 默认把 findings 当 advisory，退出码仍为 0（policy 才能改阻断）。BOM 在本机不会导致丢弃（DSH 读取经 TextDecoder 默认去 BOM）。`roots` 已按 `discover.ts` 补上 `.agents/skills` / `~/.agents/skills`。`verified` 记录为 0.3.0-rc.1 源码检视，不是行为 canary。

## DSH 规则表（`profiles/dsh.yaml`）

| 规则 id | 触发条件（`when`） | effect / outcome | 含义 |
|---|---|---|---|
| `DSH-FRONTMATTER-MISSING` | `frontmatter_missing` | `not_loaded` / `dropped` | 没有 YAML frontmatter，无 name/description 可列 |
| `DSH-DUPKEYS` | `frontmatter_duplicate_keys` | `not_loaded` / `dropped` | 重复的 frontmatter 键使 YAML 有歧义 |
| `DSH-TABS` | `frontmatter_tab_indent` | `not_loaded` / `dropped` | tab 缩进的 frontmatter 不是合法 YAML |
| `DSH-NAME-MISSING` | `name_missing` | `not_loaded` / `dropped` | 缺 `name` 字段（DSH `stringField` 要求非空字符串；当前 fact 只覆盖缺字段，不覆盖空串/非字符串） |
| `DSH-DESC-MISSING` | `description_missing or description_empty or description_type != 'str'` | `not_loaded` / `dropped` | 缺 `description`、空串/纯空白，或非字符串 |

规则字段遵循 SkillEvaluator 1.5.0 profile DSL：`effect` 只接受 `advisory`、`degraded`、`not_loaded`（没有 `error`；`not_loaded` 为最严，渲染为 `✗ dsh NOT LOADED`）。独立 `harness-check` 默认把 findings 当 advisory，退出码仍是 0；只有 `validate` 的 policy 可把 finding 升级为阻断。

验证方式（离线，2026-12-16 实测）：

```bash
prof=/mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-skillevaluator/profiles
base="$HOME/.dsh/tmp/rules-b4"
skillevaluator harness-check "$base/valid/alpha-skill" --harness dsh --harness-profiles "$prof" -v            # ✓ dsh loads
skillevaluator harness-check "$base/missing-name/no-name-skill" --harness dsh --harness-profiles "$prof" -v  # ✗ DSH-NAME-MISSING
skillevaluator harness-check "$base/missing-desc/no-desc-skill" --harness dsh --harness-profiles "$prof" -v  # ✗ DSH-DESC-MISSING
skillevaluator harness-check "$base/empty-desc/empty-desc-skill" --harness dsh --harness-profiles "$prof" -v # ✗ DSH-DESC-MISSING
skillevaluator harness-check "$base/bad-desc-type/bad-desc-type-skill" --harness dsh --harness-profiles "$prof" -v # ✗ DSH-DESC-MISSING
skillevaluator harness-check "$HOME/.dsh/skills/hermes-skill-evolution" --harness dsh --harness-profiles "$prof" -v # ✓ loads
skillevaluator harness-check "$HOME/.dsh/skills/skills-vote-local" --harness dsh --harness-profiles "$prof" -v       # ✓ loads
```

## 安装进 profile

在 `~/.dsh/profiles/web/package.json` 的 dependencies 加 `"dsh-skillevaluator": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skillevaluator"`，并把 `dsh-skillevaluator` 加进 `dsh.profile.bundles`（或直接把包 link 后 `nub install`），重启 `~/.dsh/bin/dsh-all-restart.sh`。前置条件：`~/.local/bin/skillevaluator` 已在 PATH（`uv tool install skillevaluator`）。

## 来源

- 调研：[docs/skill-evolution/SkillEvaluator.md](/mnt/Storage/projects-legacy/MyAI/docs/skill-evolution/SkillEvaluator.md)；fork `repos/skill-evolution/SkillEvaluator`。
- SkillEvaluator 本身的仓库内 skill `skills/skillevaluator/SKILL.md` 未随包复制；需要时按调研文档软链/复制。
