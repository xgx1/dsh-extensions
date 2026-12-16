# dsh-darwin

把 darwin-skill（达尔文.skill 3.0，`repos/skill-evolution/darwin-skill`）的三个确定性子命令
`check` / `pair` / `tally` 包成 DSH host 工具，并把它的 `SKILL.md` 随包带成一份 skill 说明。

- **形态**：持久安装的 host 工具插件（`type: module` 的纯 ESM JS，无构建链、无运行时依赖）。
  `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，插进 profile roster 一个 `dsh-darwin` 行即可。
- **工具**：`darwin_check`、`darwin_pair`、`darwin_tally`。每个都直接起子进程跑
  `python3 <script> <子命令> ...`（`spawn`，不经过 shell），返回统一的 `{ command, ok, exitCode, timedOut, stdout, stderr, truncated, text, … }` 与各自的结构化字段；`text` 是给模型看的可读文本（状态行 + stdout + stderr）。
- **随包 skill**：`skills/darwin-skill/` 是上游仓库的原样拷贝（`SKILL.md` + `references/` + `scripts/` + `templates/result-card.html` + `test-prompts.json`）。
  插件在 `skills` 服务在场时把它注册成 bundled provider（`source: 'bundled'`、`provider: 'dsh-darwin'`、`rank: 600`，写法照 `dsh-blender-plugin` 的 `lib/host/skill.js`），**不需要改 `~/.dsh/skills`**。

## 三个工具

参数名与语义逐条对 `python3 scripts/darwin.py <子命令> --help` 实测结果：

| 工具 | 对应子命令 | 参数 |
|---|---|---|
| `darwin_check` | `check paths... [--json] [-v] [--top N]` | `paths: string[]`（必填，≥1 项）、`json?`、`verbose?`、`top?`、`timeoutMs?` |
| `darwin_pair` | `pair --a A --b B --out OUT --key KEY [--judges N] [--tests IDS] [--redact P]... [--seed N]` | `a`、`b`、`out`、`key`（必填）、`judges?`（默认 3）、`tests?`、`redact?: string[]`（重复传 `--redact`）、`seed?`、`timeoutMs?` |
| `darwin_tally` | `tally --key KEY --votes DIR [--old-skill F] [--new-skill F]` | `key`、`votes`（必填）、`oldSkill?`、`newSkill?`、`timeoutMs?` |

输出（`output.schema` 是对象根，字段固定；`additionalProperties: false`）：

- 公共：`command`、`ok`（退出码 0 且未超时）、`exitCode`（整数或 `null`）、`timedOut`、`stdout`、`stderr`、`truncated`、`text`。
- `darwin_check` 另有：`skills`（`json: true` 时把 stdout 解析成数组，每项含 `skill/path/errors/warnings/info/lines/bytes` 及可选的 `desc_chars/tests`；非 JSON 或解析失败为 `null`）、`parseError`。
  `verbose` 与 `top` 只影响非 JSON 的表格输出（脚本在 `--json` 分支直接打印 JSON 返回，实测如此）。
- `darwin_pair` 另有：`out`、`key`（按会话工作目录解析出的绝对路径）、`judges`、`blindDirs`（`out/j1 … out/jN`，给每位评委的盲评目录）。
- `darwin_tally` 另有：`verdict`（`keep` / `revert` / `null`）、`verdictReason`——从脚本 stdout 的 `裁决：keep（严格更好）` 行解析，脚本没给出裁决或出错时为 `null`。

行为约定：

- 相对路径以**会话工作目录**为基准（`ctx.workingDirectory.ensure(exec.agent, exec.signal)`，取不到时退回进程 cwd）；`~` 原样交给脚本，由脚本自己的 `expanduser()` 展开。
- 超时：单次调用 `timeoutMs` 覆盖插件配置 `timeoutMs`，上限是配置 `maxTimeoutMs`；到点 `SIGKILL` 子进程并返回 `timedOut: true`（`text` 首行写明超时毫秒数）。
- 取消：`exec.signal` 触发时同样 `SIGKILL`，并以 `name === 'AbortError'` 的 Error 结束本次调用。
- 错误可读：脚本非零退出（如 `没找到 SKILL.md`、投票缺失、密钥在 `--out` 里）按正常结果返回 `ok: false` + 退出码 + stderr 原文进 `text`；参数不合法抛带中文说明的 Error；`python` 起不来（如没装）返回 `exitCode: null` 并在 stderr/text 写明 `无法启动 <python>：…`。

## 配置

在 profile 的 `cordis.patch.yml` / `cordis.patch.toml` 里覆盖 `id: dsh-darwin` 行的 `config`（见 `cordis.patch.yml` 注释）；非法值在插件装载时就抛错。

| 字段 | 默认 | 含义 |
|---|---|---|
| `python` | `python3` | 跑脚本的解释器 |
| `script` | 随包 `skills/darwin-skill/scripts/darwin.py` | 被包装的脚本；想直接跟随 fork 就指到 `repos/skill-evolution/darwin-skill/scripts/darwin.py` |
| `timeoutMs` | `120000` | 默认单次超时（毫秒） |
| `maxTimeoutMs` | `600000` | 单次调用 `timeoutMs` 的上限 |
| `maxOutputBytes` | `262144` | 单路 stdout/stderr 输出上限；超过时保留头尾并置 `truncated: true` |
| `registerSkill` | `true` | 是否把随包 darwin-skill 注册成 bundled skill provider |

## 随包 skill 怎么挂进 `~/.dsh/skills`

web profile 已装插件，默认走下面第 1 条（bundled provider），不需要在 `~/.dsh/skills` 里建 `darwin-skill` 软链。两条路按需要选一条：

1. **装插件**（推荐，当前 web profile 即此路径）：插件加载时通过 `ctx.inject(['skills'], …)` 注册 bundled provider，skill 名字是 `darwin-skill`（取自 `SKILL.md` frontmatter），`resourceBase` 指向插件的 `skills/darwin-skill/`，模型系统提示的技能目录里会出现它，无需任何软链。
   若同时本机 `~/.dsh/skills/darwin-skill` 也有同名软链，技能注册表按 rank 决定同一层里的同名者（重复只记一条 warning，不报错）。
2. **只用技能、不装插件**：照 `dsh-extensions` 的惯例，技能目录 = 含 `SKILL.md` 的目录（不限深度，上游层级原样保留）。当前 `dsh-extensions/install-skill.sh` 的三处扫描源是 `dsh-extensions/skills/**`、`~/projects/update-app/skills/`、`~/projects/<项目>/.dsh/skills/`，**不扫 `plugins/`**，所以不能让安装脚本代管。
   直接软链即可（不要复制，副本会漂移）：

   ```bash
   ln -s /mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-darwin/skills/darwin-skill ~/.dsh/skills/darwin-skill
   ```

   Windows（PowerShell，目录联接）：

   ```powershell
   New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\skills\darwin-skill" -Target "C:\mnt\Storage\projects-legacy\MyAI\dsh-extensions\plugins\dsh-darwin\skills\darwin-skill"
   ```

   想让它进 `dsh-extensions/skills/<组>/` 由 `install-skill.sh` 统一管理，就得在 `dsh-extensions/skills/` 下另建一个技能分组仓（上游 `xgx1/darwin-skill` 的 fork + `README.dsh-local.md`），那是独立于本插件的改动。

## 安装进 profile（2026-12-16 已完成）

`~/.dsh/profiles/web` 已装入并加载：

- `package.json` 的 `dependencies` 含 `"dsh-darwin": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-darwin"`，`dsh.profile.bundles` 含 `"dsh-darwin"`；`nub.lock` 已记录该依赖，`profiles/web/node_modules/dsh-darwin` 软链指向插件目录。
- `dsh --profile web --dump-config` 输出包含 `# == dsh-darwin` 与 `id: dsh-darwin` 行。
- profile 未覆盖 `dsh-darwin` 的 `config`，因此三个工具使用默认配置：`script` 指向随包 `skills/darwin-skill/scripts/darwin.py`（不指向 fork）。
- 重启 web 实例用 `~/.dsh/bin/dsh-all-restart.sh`。

新设备或重装时步骤相同：`~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-darwin": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-darwin"`、`dsh.profile.bundles` 加 `"dsh-darwin"` → `cd ~/.dsh/profiles/web && nub install --prefer-offline` → 重启 web 实例；之后新会话能看到 `darwin_check` / `darwin_pair` / `darwin_tally` 与技能 `darwin-skill`。

## 自检与实测

### `node tests/selftest.mjs`（在插件目录下跑，退出码 0）

覆盖：三个工具注册、bundled skill provider（`list` / `get`）、`darwin_check` 指 `~/.dsh/skills/tdd` 的表格输出与 `json: true` 解析、不存在目录的退出码 1 与 stderr 可读、`darwin_pair` + `darwin_tally` 端到端（临时目录、`seed: 1`、votes 里带 `fact_claim`）、投票缺失时退出码非 0 且 `verdict: null`、单次 `timeoutMs: 1` 触发 `timedOut`、参数校验报错文案、`AbortSignal` 取消得到 `AbortError`、装载期配置校验。

实际结果：

```text
dsh-darwin selftest 通过：三个工具 + 随包 skill provider + check/pair/tally/超时/取消/参数校验
```

### `darwin_check` 对 `~/.dsh/skills/tdd` 的自测

用插件注册出的 `darwin_check` 工具执行 `{ paths: ['~/.dsh/skills/tdd'], json: true }`（cwd = 插件目录）：

```json
{
  "ok": true,
  "exitCode": 0,
  "skills": [
    {
      "skill": "tdd",
      "path": "/mnt/Storage/projects-legacy/MyAI/dsh-extensions/skills/mattpocock-skills/skills/engineering/tdd",
      "errors": [],
      "warnings": [],
      "info": ["没有 test-prompts.json，实测维度无从评起"],
      "lines": 47,
      "bytes": 4406,
      "desc_chars": 225
    }
  ]
}
```

不带 `json` 时 `text` 是脚本原样的表格（`体检 1 个 skill`、表头、`■ tdd` 明细）。

### 直接用脚本对照（同一份 `darwin.py`）

```bash
python3 repos/skill-evolution/darwin-skill/scripts/darwin.py check ~/.dsh/skills/tdd
```

输出同为 `体检 1 个 skill（证据等级 E0：只读文件，没有运行）`，`tdd` 0 错误 0 警告 1 提示，退出码 0。

### harness schema 校验（对照 `@deepseek-ai/dsh-tools` 的 JSON Schema 子集）

用 `deepseek-harness/packages/core/tools/lib/index.js` 的 `assertSupportedJsonSchema` 校验三个工具的 `parameters` 与 `output.schema`，并用 `validateJsonSchemaValue` 校验一次真实 `darwin_check --json` 的返回值：

```text
schemas OK for 3 tools
output value validates; skills[0] = {…"skill":"tdd","errors":[],"warnings":[],"info":["没有 test-prompts.json，实测维度无从评起"],"lines":47,"bytes":4406,"desc_chars":225}
render blocks: 1 text
```

（该脚本是一次性命令，没有入库；入库的自检只有 `tests/selftest.mjs`。）

## 随包 skill 的来源与同步

- 来源：`repos/skill-evolution/darwin-skill`（fork `xgx1/darwin-skill`，HEAD `92669bde`，`v3.0.3`，MIT，作者花叔 alchaincyf）。
- 原样拷贝：`SKILL.md`（sha256 `d695eb7a1532715cbc51166fb3734b6bbd589b328bd4431b59ae8880efbcd4a2`）、`references/*.md`（5 篇）、`scripts/darwin.py`（sha256 `d55da8f4a6ea4b47fca38d146fe03fb7757cf5c8ed02ef23c17475abe7e28c5a`）、`scripts/screenshot.mjs`、`templates/result-card.html`、`test-prompts.json`。
- 没拷：`assets/`（14 MB 宣传图）、`_archive/`、`showcase.html`、`docs/`、上游 `README*.md`、`templates/result-card.png`（656 KB 卡片位图）。`SKILL.md` 正文只引用已拷进来的 `references/`、`scripts/`、`templates/result-card.html`，体检脚本不会报「引用的文件不存在」。
- 同步方式：上游更新后从 fork 重新 `cp` 上述文件覆盖，并用 `sha256sum` 对照；`darwin_check` 对 `skills/darwin-skill` 自身跑一遍应仍是 0 错误 0 警告（当前实测：0 错误 0 警告 1 提示「软化措辞 3 处」，350 行正文、description 341 字符、测试集 4 条）。
- 没改 `SKILL.md` 正文：它仍让 agent 用 `python3 .../scripts/darwin.py` 直接调脚本。装了插件后模型可以用 `darwin_*` 工具，也可以照技能里的原命令跑（同一份脚本）。

## 已知限制与风险

- **真实 profile 装载（2026-12-16 已确认）**：`~/.dsh/profiles/web` 已装并加载 `dsh-darwin`（见「安装进 profile」节）；工具与随包技能由插件装载时注册。包内自检与 harness schema 校验仍是改动后的回归手段。
- **随包副本会与 fork 漂移**：默认 `script` 指向插件内副本；想跟随 fork 更新要么重拷、要么把配置 `script` 指到 fork 路径。
- **`verdict` / `skills` 是解析产物**：`verdict` 依赖脚本 stdout 的 `裁决：keep（…）` 行格式；`skills` 依赖 `--json` 输出是数组。上游改格式时这里会变 `null`（`text` 与 `stdout` 仍是原文）。
- **JSON 模式下 `verbose` / `top` 无效**：脚本 `--json` 分支忽略它们（实测读源码与 `--help` 一致），工具描述里已注明。
- **`~/` 只由脚本展开**：插件不替路径做 `expanduser`；`paths` 里写 `~` 能工作是因为 `darwin.py` 自己调用 `Path.expanduser()`。`blindDirs` / `out` / `key` 的绝对路径由插件按 `~` 与 cwd 展开。
- **输出截断**：`maxOutputBytes`（默认 256 KiB）按单路 stdout / stderr 截断并保留头尾；全量体检 300+ 个 skill 的 JSON 可能超限，需要时调大配置或用 `maxOutputBytes` 上限内的 `json:false` 表格。
- **写路径不受插件限制**：`darwin_pair` 会按参数写 `out` 与 `key`，`darwin_tally` 只读；插件不额外校验 `key` 是否在 `out` 里（脚本自己会拒绝），也不阻止 `out` 指向任意目录。
- **被检查侧只读**：`check` 不改任何文件；`pair` / `tally` 只写各自的 `--out` / `--key` 参数（与调研文档一致）。
