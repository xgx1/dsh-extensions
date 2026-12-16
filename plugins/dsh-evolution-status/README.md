# dsh-evolution-status

DSH 侧边栏「自进化」状态面板：只读探测本机 8 个自进化工具/技能的 venv、CLI、profile 配置、上游仓库与运行产物目录，按卡片展示。浏览器端每 10 秒（也可手动）轮询宿主插件在 `127.0.0.1:10012` 提供的 `/status` JSON。

面板内容全部来自本机文件/目录的真实只读探测：**不启动子进程、不联网、不调用模型、不写文件**；每次请求都重新读取配置与目录，因此 `cordis.patch.toml` 后续写入/修改无需重启面板即可看到。`apiKey` 等敏感值只显示「已配置/未配置」，绝不明文输出。

## 文件

- `package.json` — `type: module`，`main`/`exports`（`.`、`./client`、`./package.json`），`dsh.bundle.patch=./cordis.patch.yml`，`dsh.client={platform:"web",inject:["@deepseek-ai/dsh-client-ui-sidebar"]}`。
- `cordis.patch.yml` — bundle patch，向 profile roster 插入 `id: dsh-evolution-status` 行。
- `lib/index.js` — host 半边：启动/关闭本地 HTTP 服务（`GET /status`、`GET /health`），导出 `name`、`apply`、`createStatusServer`、`startStatusServer`、`resolveConfig`、`DEFAULT_PORT`。
- `lib/collector.js` — 8 张卡片的只读采集器；导出 `collectStatus`、`TOOL_DEFS`、`parseCordisPatch`、`DEFAULT_PORT`。
- `lib/client.js` — 浏览器半边（手写 CJS，走 `window.__ModuleLoader__.load`，无需构建），注册侧边栏入口「自进化」（order 16）与主面板 `evolution-status`。
- `tests/selftest.cjs` — 离线自检（真实环境只读 smoke、缺 home 容错、单卡片异常隔离、TOML 解析与密钥遮蔽、HTTP 服务、client bundle 契约）。

## 8 张卡片与数据来源

| 卡片 | 数据来源（全部只读） |
|---|---|
| SkillOpt | `~/.dsh/profiles/web/cordis.patch.toml` 的 `skillopt`/`dsh-skillopt` 条目（`pythonCmd`/`source`/`backend`/`project`/`module`/`timeoutMs` 等）；`~/.dsh/venvs/skillopt`（`pyvenv.cfg`、`skillopt-*.dist-info`、editable 标记）；`~/.skillopt-sleep` 状态目录是否存在。 |
| SkillLens | profile 条目 `dsh-skilllens`（`python`/`repo`/`timeoutMs`/`maxTimeoutMs`，默认值来自插件）；`~/.dsh/venvs/skilllens`；`repos/skill-evolution/SkillLens`（`pyproject.toml` / `skilllens/__init__.py` 版本）。 |
| EvalOpt | profile 条目 `dsh-evalopt`（`python`/`repo`/`baseUrl`/`model`/`apiKey`/`timeoutMs` 等）；`~/.dsh/venvs/evalopt`（`pyvenv.cfg`、requests/numpy/pillow dist-info）；`repos/skill-evolution/EvalOpt`；`baseUrl/model` 回落到 `EVALOPT_BASE_URL`/`EVALOPT_MODEL` 或默认 `https://api.openai.com/v1`、`gpt-4o`。 |
| Hermes Skill Evolve | profile 条目 `dsh-skill-evolve`（`python`/`repo`/`apiBase`/`timeoutMs`/`outputDir`，默认 `apiBase=http://127.0.0.1:10003/v1`、`outputDir=~/.dsh/tmp/hermes-evolve-output`）；`~/.dsh/venvs/hermes-evolve`（`pyvenv.cfg`、`dspy-*.dist-info`）；`dsh-extensions/skills/hermes-skill-evolution/evolution/skills/evolve_skill.py`；输出目录存在时统计子目录数。 |
| SkillEvaluator | profile 条目 `dsh-skillevaluator`（`binary`/`profilesDir`/`timeoutMs`/`maxTimeoutMs`）；`PATH` 与 `~/.local/bin` 查找 `skillevaluator`（解析软链后的 uv tool dist-info 版本）；`dsh-extensions/plugins/dsh-skillevaluator/profiles/dsh.yaml` 存在与规则数。 |
| SkillSearch | profile 条目 `skill-search`（缺省即 bundle 默认：`mode=on_demand`、`skillsDirs=["~/.dsh/skills"]`、`shareSkills=false`、三个远端端点空、`indexBody=false`）；`skillsDirs` 跟随软链统计 `SKILL.md`；`dsh-extensions/plugins/dsh-skill-search/package.json` 版本与 `lib/index.js` 是否已构建；`~/.dsh/skillsearch-bundles`、`~/.evermind-skillsearch` 缓存目录。 |
| Skills Vote | `~/.dsh/skills/skills-vote-local/configs/config.yaml`（`routing.mode`、`max_passes`、`retrieval.method`、`retrieval_context.mode`、`skill_library.include`）；`SKILL.md` frontmatter 版本；`skill_library.include` 通配根下 `SKILL.md` 计数；`.skills` 本地索引目录条目数。 |
| FreeHand | 二进制 `freehand`（`PATH` / `~/.local/bin`，uv tool `freehand-ai-*.dist-info` 版本）；`~/.local/state/freehand-home/config.json`（`provider`/`model`/`reasoning_effort`/`api_base`/`auth`）；`~/.local/state/freehand-home/sessions` 条目数。 |

每张卡片的 `status` 语义：

- `ok`：已接入且有可用的关键组件（如 profile bundle/配置存在、解释器/CLI 与仓库/规则集齐全）。
- `warn`：部分可用或未接入 profile（例如 venv/CLI 存在但无 bundle/配置条目）。
- `off`：未配置/未安装/目录不存在（例如 `~/.skillopt-sleep` 尚无运行时不会单独导致 `off`，卡片仍按主组件判定）。
- `error`：该卡片采集函数抛异常；只影响本卡片，`facts` 里记录异常信息，其余 7 张卡片照常采集，`summary.error` 计数加一。

每张卡片还带 `kind`（类别说明）、`facts`（3–5 条 `{label, value, tone?}`）、`sources`（读取的绝对路径列表）。

## HTTP 接口与端口

- 监听：`127.0.0.1:10012`（仅回环；默认值避开了本机已占用的 10007 等端口）。可用 profile 配置 `port` 或环境变量 `DSH_EVOLUTION_STATUS_PORT` 改端口。
- `GET /status`：200 JSON，带 `Access-Control-Allow-Origin: *`、`Cache-Control: no-store`。响应形状：

```json
{
  "ok": true,
  "name": "dsh-evolution-status",
  "generatedAt": "2026-12-16T08:00:00.000Z",
  "at": 1765872000000,
  "summary": { "total": 8, "ok": 8, "warn": 0, "off": 0, "error": 0 },
  "tools": [
    {
      "id": "skillopt",
      "title": "SkillOpt",
      "kind": "DSH 工具插件（skillopt_* × 7）",
      "status": "ok",
      "facts": [{ "label": "接入状态", "value": "profile bundle 已登记 · 有 cordis 配置条目" }],
      "sources": ["…/cordis.patch.toml", "…/package.json", "…/.dsh/venvs/skillopt", "…/.skillopt-sleep"]
    }
  ]
}
```

- `OPTIONS /status`：204 + 同样的 CORS 头；`GET /health`：`{ok:true,name,at}`；其它路径 404 JSON；非 GET/OPTIONS 返回 405 JSON；采集器抛错时返回 500 `{ok:false,error}`。
- 端口冲突/监听失败时 host 只记录错误日志（含 `[code]`），不会抛出中断宿主；面板顶部会显示「连接中断」并每 10 秒重试。
- 浏览器半边默认轮询间隔 10,000 ms；可以点「手动刷新」立即请求；请求失败时保留上次快照并提示上次更新时间。如需换端口，可在页面加载前设置 `window.__DSH_EVOLUTION_STATUS_PORT__ = 端口号`（或同步修改 `lib/client.js` 中的 `STATUS_PORT` 默认值）。

## 安装进 profile（本次交付未修改任何 profile）

本次任务按要求只新建插件包，**未改 `~/.dsh/profiles/web`、未重启 `dsh-web`、未 commit/push**。后续集成步骤：

1. `~/.dsh/profiles/web/package.json`：
   - `dependencies` 增加：`"dsh-evolution-status": "link:/mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-evolution-status"`
   - `dsh.profile.bundles` 数组追加：`"dsh-evolution-status"`
2. 刷新依赖并重启实例：

   ```bash
   cd ~/.dsh/profiles/web && nub install --prefer-offline
   ~/.dsh/bin/dsh-all-restart.sh dsh-web.service
   ```

3. （可选）改端口：在 `~/.dsh/profiles/web/cordis.patch.toml` 追加

   ```toml
   [[entry]]
   id = "dsh-evolution-status"
   [entry.config]
   port = 10012
   ```

   并在浏览器端设置 `window.__DSH_EVOLUTION_STATUS_PORT__` 或把 `lib/client.js` 的 `STATUS_PORT` 默认值改成同一端口。

4. 浏览器端无需构建：`lib/client.js` 是手写 CJS bundle，宿主按请求读取；改 `client.js` 后刷新页面即生效。

## 验证

```bash
cd /mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-evolution-status
for f in lib/collector.js lib/index.js lib/client.js tests/selftest.cjs; do node --check "$f"; done
node tests/selftest.cjs
# 集成后实时检查：
curl -s http://127.0.0.1:10012/status | head -c 600
```

自检覆盖：

1. 真实环境 `collectStatus()` 只读 smoke：8 张卡片顺序/字段齐全（`facts` 3–5 条、全部字符串可 JSON 序列化）、`summary` 与卡片状态计数一致；当前本机 8 张均为 `ok`。
2. 缺 `home`/缺 profile 的容错：临时目录 + 空 `PATH` 下仍返回 8 张卡片且全部 `off`，不抛异常、JSON 可序列化。
3. 单卡片异常隔离：覆盖 `skillopt` 采集器抛 `boom-card`，该卡片 `status=error` 且其余 7 张照常为 `off`，`summary.error=1`。
4. TOML 子集解析：`[[entry]]`/`[[entry.insert]]`、`[entry.config]`、字符串/数字/布尔/数组；含 `apiKey` 的样例输出中不出现明文密钥，只显示「profile 已配置」。
5. HTTP：`createStatusServer` 桩采集器 → 启动 → `GET /status` 200 JSON（CORS `*`、`no-store`）→ `OPTIONS` 204、`/health`、404、405、采集器抛错 500 → 关闭；真实 `startStatusServer({port:0})` → `GET /status` 200（8 张卡片）→ 关闭。
6. client bundle 契约：id `dsh-evolution-status`、`inject:['slots']`、注册 `main`（key `evolution-status`）与 `sidebar.panellist`（id `evolution-status`、order 16、label「自进化」）；样式只用主题角色令牌（十六进制仅限 `light-dark()` 兜底）、无过渡/动画；图标与标题可渲染；源码含 `POLL_MS = 10000` 和端口覆盖钩子。
7. `package.json`/`cordis.patch.yml` 契约（exports、bundle patch、dsh.client、sidebar inject、插件 id）。

本次实际结果（2026-12-16）：4 个文件 `node --check` 通过；`node tests/selftest.cjs` 退出码 0，输出 `SELFTEST OK: collector(8 cards) + missing-home + error-isolation + HTTP /status + client bundle + package contract`，当前 8 张卡片：`skillopt=ok, skilllens=ok, evalopt=ok, hermes-evolve=ok, skillevaluator=ok, skill-search=ok, skills-vote=ok, freehand=ok`。

## 已知限制

- 仅做只读文件系统探测；不做真实模型调用/CLI 执行，因此不判断上游模型端点当前是否可用（只显示配置值与路径/版本）。
- `cordis.patch.toml` / `skills-vote-local/config.yaml` 用的是轻量级解析器（覆盖本插件关心的条目、标量、行内/多行数组与简单嵌套），不是完整 TOML/YAML 实现；语法极端或把配置写成其他形态（如引用变量）时按未配置显示，不会影响其它卡片。
- profile 的 `package.json` 中 bundle 登记与 `cordis.patch.toml` 的配置条目分开判断；只登记 bundle 时卡片仍可能为 `ok`（使用插件默认值）。
- EvalOpt 的 `baseUrl`/`model` 未在 profile 配置时显示插件默认值（`EVALOPT_*` 环境变量仅作为回落展示，不读取 dsh-web 进程外的真实 env）。
- 输出目录统计只做存在性/条目数，不读取产物内容；`~/.skillopt-sleep` 等尚无运行状态时显示「不存在」。
- 端口默认 `10012` 写死在 host 与 client；改 host 端口时需同时在浏览器设置 `window.__DSH_EVOLUTION_STATUS_PORT__`（或改 `client.js`），否则面板连接失败。client 也仅面向 Web 平台。
- 尚未在真实 profile 装载验收（本次任务禁止改 profile/重启）：`dsh-web` 内实际加载与侧边栏显示需按上面「安装进 profile」步骤后确认。
- 无历史曲线/持久化：每次 `/status` 都是当前快照；浏览器端 10 秒轮询。
