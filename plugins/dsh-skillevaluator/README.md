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

- `node --check index.js` 通过。
- `skillevaluator harness-check ~/.dsh/skills/tdd --harness dsh --harness-profiles ./profiles` → 退出 0，`✓ dsh`、`1 of 1 load`（用真实受管技能验证了 profile 可被加载和求值）。
- `dsh.yaml` 的规则只覆盖 3 条通用 frontmatter 规则（缺 frontmatter、重复键、tab 缩进）；DSH 的 listing 截断/软链/项目级发现等行为未实测，待补。`verified` 记录为 0.3.0-rc.1 源码检视，不是行为 canary。
- `quality-check` / `tier1` / `tier2` 的 CLI 参数来自 `--help` 快照，插件测试未逐一实跑（首次 tier1 可能下载 skillspector wheel）。

## 安装进 profile

在 `~/.dsh/profiles/web/package.json` 的 dependencies 加 `"dsh-skillevaluator": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skillevaluator"`，并把 `dsh-skillevaluator` 加进 `dsh.profile.bundles`（或直接把包 link 后 `nub install`），重启 `~/.dsh/bin/dsh-all-restart.sh`。前置条件：`~/.local/bin/skillevaluator` 已在 PATH（`uv tool install skillevaluator`）。

## 来源

- 调研：[docs/skill-evolution/SkillEvaluator.md](/mnt/Storage/projects-legacy/MyAI/docs/skill-evolution/SkillEvaluator.md)；fork `repos/skill-evolution/SkillEvaluator`。
- SkillEvaluator 本身的仓库内 skill `skills/skillevaluator/SKILL.md` 未随包复制；需要时按调研文档软链/复制。
