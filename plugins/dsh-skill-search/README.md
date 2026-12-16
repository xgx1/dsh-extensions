# dsh-skill-search

DSH 的技能检索插件：按需（`skill_search` 工具）或每轮自动（`agent/pre-step` 注入）从本地技能目录检索 `SKILL.md`，可选融合远端目录（SkillHub / ClawHub / SkillHub CN），按相关性 gate 筛选后把命中技能的正文交给模型。

移植自 EverMind-AI/SkillCorpus 的官方 DSH 插件 `skillcorpus_plugin/engine-typescript`（`@evermind-ai/dsh-skill-search` v0.4.0，fork `xgx1/SkillCorpus` 提交 `f909964`，Apache-2.0；本目录保留上游 `LICENSE`）。零 DSH 源码改动，纯 profile 插件（`dsh.bundle.patch`）。

## 相对上游的本地改动

1. **去掉 `@deepseek-ai/dsh-invariants` 依赖**：删除 `src/invariant.ts`、`./invariant` 导出和 package.json 里的 peer/dev 依赖；上游那行空实现 companion 在当前 DSH 不再需要。
2. **本地源跟随软链，`skillsDirs` 支持 `~`**：`src/local-source.ts` 的 `walk()` 对符号链接目录和符号链接 `SKILL.md` 做 `stat` 跟随，并用 `realpath` 记录已访问目录防环；`src/index.ts` 对 `skillsDirs` 展开开头 `~`。因此可以直接配 `~/.dsh/skills`（`install-skill.sh` 管理的全是软链）。
3. **按本机 nub + profile 方式安装与构建**：不再是 DSH 源码仓内的 workspace 成员（无五件套 / tsconfig references / gen-tsconfig-paths），改为独立包：`nub install` + `nub run build`（tsdown → `lib/index.js` + `lib/index.d.ts`，`lib/` 已 gitignore）+ `dsh.bundle.patch` 指向 `cordis.patch.yml`，profile 侧用 link 依赖 + `dsh.profile.bundles` + `cordis.patch.toml` 配置（见下）。
4. **适配本机 DSH 0.3.0-rc.1 API**（typecheck 发现并修复）：
   - 改写器 / gate 的内部模型调用改用 `GenerateOptions` 的普通 `RequestUserInput`（`{ role: 'user', content }`），不再使用已删除的 `source.kind: 'plugin'`；
   - 工具名单从已删除的 `tools.schemas(agent)` 改为 `tools.getAll(agent).map(d => d.name)`，并吞掉 root 未加载时的异常；
   - 测试：`agent/pre-step` payload 补 `modelSelection`；`parity.test.ts` 的 `mtimeNs` 改用 `statSync(..., { bigint: true })`；测试导入改为相对路径。
5. **测试与默认配置**：
   - 上游 vitest 用例落后于 0.4.0 实现（rewriter 已无 `need_retrieval` 否决、CJK 分词保留整段、`indexBody` 默认 false、默认 `mode` 已是 `on_demand`），已同步修正并补充软链目录 / 软链 `SKILL.md` 用例；
   - 测试中关闭 `shareSkills` 与三个远端目录（上游测试默认会写 `~/.evermind-skillsearch`、访问 SkillHub/ClawHub 并下载 bundle），并新增离线 smoke；
   - `cordis.patch.yml` 的 bundle 默认配置改为本地安全形态：`mode: on_demand`、`skillsDirs: ['~/.dsh/skills']`、`shareSkills: false`、`hubEndpoint / clawhubEndpoint / skillhubCnEndpoint` 全为空；代码里 `Config` 的上游默认仍开外部目录，若绕过 bundle 直接挂插件名必须自己覆盖这些键。

## 配置项（节选，完整见 `src/index.ts` 的 `Config`）

| 键 | 默认（代码） | 说明 |
| --- | --- | --- |
| `mode` | `on_demand` | `on_demand` 注册 `skill_search` 工具；`auto` 每步 pre-step 检索并注入命中正文 |
| `skillsDirs` | `['.dsh/skills']` | 扫描 `SKILL.md` 的目录（最深 5 层，跟随软链，支持 `~`）；本部署用 `['~/.dsh/skills']` |
| `shareSkills` | `true` | 跨宿主共享库 `~/.evermind-skillsearch`；本部署设 `false`（不写 home、不扫其它宿主） |
| `hubEndpoint` / `clawhubEndpoint` / `skillhubCnEndpoint` | 上游三个外部 URL | 空串关闭对应远端目录；本部署全关 |
| `indexBody` | `false` | 是否把技能正文纳入 BM25；默认只索引名称+描述 |
| `rewrite` / `gate` | `true` / 有远端目录时 true | 需要配了 `provider`+`model` 才真正启用；只配一个加载报错 |
| `provider` / `model` | `''` | 改写器与 gate 共用一路模型；都不配时不做模型调用、按排名返回/注入 |
| `topK` / `gatePool` / `maxSelect` | `2` / `10` / `2` | 注入或返回的条数上限 / gate 候选池 / gate 保留上限 |

## 构建与测试

```bash
cd /mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skill-search
nub install --prefer-offline --registry=https://registry.npmmirror.com   # 首次；devDeps 为 link:../../../deepseek-harness/... 相对路径 + tsdown/vitest/typescript/tsx
nub run build        # tsdown：lib/index.js 103.33 kB + lib/index.d.ts 32.20 kB
nub run typecheck    # tsc --noEmit 通过（对 deepseek-harness 0.3.0-rc.1）
nub run test         # vitest：tests/*.spec.ts，2 文件 40 用例全过
nub run test:node    # tsx --test tests/parity.test.ts tests/bundle.test.ts，65 用例全过
nub run test:offline # 离线最小自测（见下）
```

> `test:offline` 脚本写成 `env -u NODE_OPTIONS -u NODE_PATH /usr/bin/node tests/offline-smoke.mjs`：`nub run` 会注入 `--conditions=nub` 与 nub 运行时 preload，把 link 进来的 DSH 包解析到 `.ts` 源码，其 oxc transpiler 不支持 `dsh-llm` 里的 Stage-3 decorators 会报错（只影响直接 `node` 的脚本；宿主机生产不走 nub）。其它机器/平台可直接 `node tests/offline-smoke.mjs`。

### 离线最小自测（不联网、只用本地源、`on_demand`）

`tests/offline-smoke.mjs` 用真实 Cordis Loader 加载构建产物 `lib/index.js`：

- 配置：`mode: on_demand`、`shareSkills: false`、`skillsDirs` 指向临时目录（一个符号链接技能目录 + 一个符号链接 `SKILL.md`）、`hubEndpoint=''/clawhubEndpoint=''/skillhubCnEndpoint=''`、`rewrite:false`、`gate:false`、不配 `provider/model`；
- 把全局 `fetch` 换成记录并抛错的桩，设置临时 `SKILLSEARCH_HOME`，断言零网络请求、不创建 `~/.evermind-skillsearch`；
- 断言注册了 `skill_search`；查询命中软链目录技能与软链文件技能，返回 `matched: true` 且正文包含技能内容；无命中返回 `matched: false` 与 `No skill in the library matches ...`。

2026-12-16 本机实跑（Linux，node v26.14.0）`nub run test:offline` 输出（连续 3 次均通过）：

```json
{
  "ok": true,
  "pid": 1087219,
  "mode": "on_demand",
  "registeredTools": [
    "skill_search"
  ],
  "matched": {
    "pdfTablesSymlinkDir": true,
    "gitBisectSymlinkFile": true
  },
  "miss": {
    "matched": false,
    "message": "No skill in the library matches \"kubernetes networking\". Proceed without one."
  },
  "fetchCalls": 0,
  "sharedRegistryCreated": false
}
```

同样实跑结果：`nub run test` 40/40 通过；`nub run test:node` 65/65 通过；`nub run typecheck` 退出 0；`nub run build` 退出 0。测试期间没有产生 `~/.dsh/skillsearch-bundles` 或 `~/.evermind-skillsearch`。

## 安装（本机 nub + profile `cordis.patch.toml`，当前未执行）

> 当前状态（2026-12-16）：插件已建好、构建并通过离线自测；按任务约定**未改** `~/.dsh/profiles/web`、**未重启** `dsh-web`。以下步骤供后续接入。

1. **在插件目录装依赖并构建**（`lib/` 不入库，profile 的 link 指向本目录，新检出必须先 build）：

   ```bash
   cd /mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skill-search
   nub install --prefer-offline
   nub run build
   ```

2. **在 profile manifest 登记**（`~/.dsh/profiles/web/package.json`）：
   - `dependencies` 加一行 `"dsh-skill-search": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/plugins/dsh-skill-search"`；
   - `dsh.profile.bundles` 数组追加 `"dsh-skill-search"`（bundle 的 `cordis.patch.yml` 会插入 `id: skill-search` 这一行，默认值即本地安全配置）。

   然后在 profile 目录刷新依赖：

   ```bash
   cd ~/.dsh/profiles/web
   nub install --prefer-offline
   ```

3. **在 `~/.dsh/profiles/web/cordis.patch.toml` 覆盖/确认配置**（bundle 默认已是下列值；显式写出来便于审阅与调整）：

   ```toml
   [[entry]]
   id = "skill-search"

   [entry.config]
   mode = "on_demand"              # 或 "auto"（每步注入）
   skillsDirs = ["~/.dsh/skills"]  # install-skill.sh 的软链树，walk 会跟随
   shareSkills = false
   hubEndpoint = ""                # 三个远端目录留空 = 只用本地源、不联网
   clawhubEndpoint = ""
   skillhubCnEndpoint = ""
   # rewrite = true                # 需要 gate/改写时再配 provider + model（两者必须同时给）
   # gate = true
   # provider = "<provider>"
   # model = "<model>"
   ```

   - `on_demand`：新会话工具表里出现 `skill_search`，模型按需搜索；`auto`：每个 `agent/pre-step` 检索并注入（两条路径互斥，只跑一种）。
   - 本机 host 层的 `tool-skill` 已由 `@deepseek-ai/dsh-web-app` 默认禁用（`dsh --profile web --dump-config` 可见 `- id: tool-skill ... disabled: true`）；个别 preset 仍会在会话内挂自己的目录式 `tool-skill`，与 `skill_search` 并存不影响正确性。若要与本插件二选一，再在对应 preset 停用 `tool-skill`。
   - 如要恢复远端 SkillHub/ClawHub 检索，填回 endpoint（并配 `gate` / `provider` / `model`），注意远端命中的 bundle 会下载到 `~/.dsh/skillsearch-bundles`。

4. **重启 `dsh-web` 生效**（按本机惯例）：`~/.dsh/bin/dsh-all-restart.sh`，然后在 GUI 开新会话确认工具列表出现 `skill_search`（或 `auto` 模式的消息注入）。

## 已知限制与风险

- **本地扫描缓存**：进程内缓存技能索引；只有共享目录有 watcher，`~/.dsh/skills` 的增删改需新会话/重启才可见（上游已知限制，`LocalSkillSource.invalidate()` 未接到公共触发）。
- **默认值的外联风险**：绕过 bundle 默认配置直接挂插件（或改了 endpoint）会访问外部 SkillHub/ClawHub 并写 `~/.dsh/skillsearch-bundles`；代码默认 `shareSkills: true` 还会写 `~/.evermind-skillsearch/registry.json`。接入时保留本目录 `cordis.patch.yml` 或显式覆盖。
- **gate 不是免费的**：配 `provider/model` 后每轮（auto）或每次调用（on_demand 命中后）有改写器 + gate 两次辅助模型调用；只配一个会在加载时失败。不配则不做相关性判断，按 BM25 排名取 `topK`。
- **上游 fork 未修改**：`repos/skill-evolution/SkillCorpus` 的 `skillcorpus_plugin/engine-typescript` 仍是 `f909964` 原样；所有修复只在 `dsh-extensions/plugins/dsh-skill-search` 副本里，未提交/未推送任何仓库。
- **DSH API 仍处 rc**：已对 0.3.0-rc.1 类型与测试验证；升级宿主后需重跑 `nub run typecheck` / 测试，关注 `agent/pre-step` payload、`tools.getAll`、消息 source 约定。
- **依赖链接**：`devDependencies` 的 `@deepseek-ai/*` 是 `link:../../../deepseek-harness/...` 相对路径（与其它 dsh-extensions 插件一致，双机共用）；运行时由插件目录的 `node_modules` 解析（`nub install` 后存在），所以 `node_modules` 必须留在工作区，或换机器后重新 `nub install`。
