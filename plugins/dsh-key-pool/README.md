# dsh-key-pool

DSH 侧边栏的「API 池」插件（Rust core 版）：插件本体等价承载原本地 auto-router 服务——
多账号池 `/v1/chat/completions` 转发（并发闸、冷却/故障切换、TPM 重试、会话粘性、图片压缩）、
`/status` 与 `/api/*` 控制面、上游额度轮询（opencode / open-design / sensenova / agy）、
用量台账（`usageSummary`）、探活与登录巡检。实现是 Rust core（`dsh-key-pool-core`）+
薄 TS DSH 宿主桥接（租赁并监管子进程）；浏览器半边仍是侧边栏「API 池」面板。
面板显示每个模型账号池的实时状态——每 key 并发占用、冷却倒计时、已转发请求数、最近成功时间、
上游额度读数（每窗口剩余百分比/重置时间、余额或积分，每 10 分钟刷新，`usagePollMs` 可调）、最近错误。

## Omni 音视频输入

`POST /v1/chat/completions` 的 `model: "omni"` 默认在选池及重试前转换内联 Base64（含 data URL）。需要 PATH 中支持 `fd:` 的 ffmpeg / ffprobe 与 libmp3lame。音频转 16 kHz 单声道 24 kbps MP3；视频每秒最多一帧，全片最多 24 张长边 ≤512 的低细节 JPEG，另附首条音轨。短暂动作可能遗漏，音频按时长计费时降码率不降低其 token 数。

请求顶层 `"raw": true` 跳过音视频转换，该字段不发往上游。原生视频仍需支持 video 的池成员。默认不下载远程链接，转换失败返回 422，不回退原件。单项限时 90 秒；原请求仍受 128 MiB 限制。

## 形态

- **Rust core**（`rust/`，crate `dsh-key-pool-core`，lib + bin）：整个 auto-router 服务的实现。
  二进制 `rust/target/release/dsh-key-pool-core`；CLI 与旧 `auto-router.mjs` 兼容：
  `--config <path>`（默认 `$AUTO_ROUTER_CONFIG` 或 `~/.dsh/bin/auto-router.json`）、
  `--extra <path>`（默认同目录 `auto-router.pools.json`，env `AUTO_ROUTER_EXTRA`）、
  `--selftest`、`--help`、`--version`；配置与 env 键（`statePath`/`pinsPath`/`usageLedgerPath`/
  `credentials`/`AUTO_ROUTER_STATE`/`AUTO_ROUTER_PINS`/`AUTO_ROUTER_USAGE_LEDGER`/`AUTO_ROUTER_NODE`/`AUTO_ROUTER_LOGIN_SCRIPT`/
  `AUTO_ROUTER_NOTIFY_CMD` 等）与旧版一致。
- **宿主半边**（`lib/index.js`，由 `src/index.ts` + `src/core.ts` 经 tsdown 构建）：
  `name = 'dsh-key-pool'` 的 Cordis 插件，只负责解析二进制与配置路径、spawn 子进程、
  按行转日志、崩溃退避重启（`restartDelayMs` 默认 3000，上限 30s）、`ctx.effect` 关闭时
  SIGTERM→2s→SIGKILL。spawn 失败只 log 不抛。配置项：`configPath`、`extraConfigPath`、`core`、
  `env`、`restartDelayMs`、`enabled`。不注册 DSH 服务/路由/provider。
- **浏览器半边**（`lib/client.js`）手写 CJS，走 shell 的 `window.__ModuleLoader__` 契约，只依赖 `react`。
  没有构建链：宿主按请求读插件文件，改完 `lib/client.js` 刷新页面即生效（无需重启 `dsh-web`）。
  注册两个 slot：`sidebar.panellist`（侧边栏「API 池」图标，order 14）与 `main`（主面板，key `key-pool`）。
  （tsdown 只输出 `lib/index.js`/`lib/index.d.ts` 且 `clean: false`，不覆盖 `lib/client.js`。）

## 界面

- 颜色只引用 `dsh-dracula-theme` 暴露的 `--md-sys-color-*` 角色令牌（surface / on-surface / primary / success / warning / error / outline），由 `installStyles()` 往 `<head>` 注入唯一的 `<style data-dsh-key-pool-style>`；`light-dark()` 只在令牌缺失时兜底。没有内联色值、没有动画/过渡，深浅主题共用一套规则。
- 头部一行汇总：池数与账号数、并发占用 / 总并发、异常徽标（未读到 key / 冷却中 / 额度告警 / 额度读取失败）、下次探活倒计时与额度更新时间。
- 顶部「用量总览」卡片（页面最上面，头部汇总之下）：
  - 8 项 token 指标——本小时用量、上小时用量、本日用量、本日预计用量、昨日用量、本月用量、上月用量、预计本月总用量——全部是**输入 + 输出 tokens**（上游 `prompt_tokens + completion_tokens` 口径；主实例 auto-router 把每个响应的 `usage` 落到 `~/.dsh/auto-router-usage.json` 小时桶，`/status` 的 `usageSummary` 输出汇总）。本日预计 = 本日用量 × 24 小时 / 已覆盖时长，预计本月总用量 = 本月用量 × 当月总时长 / 已覆盖时长（线性外推）；已覆盖时长 = 现在 − max(周期起点, 台账覆盖起点)，即统计起点晚于今日 0 点/月初时从 `trackingSince` 算起，不会把刚回填的几小时摊到整个周期的已过时间上。上月用量仅当小时桶台账从该自然月开始前就持续统计时给数，否则显示「—」并在悬停提示统计起点。所有 token 数值**统一以 B（十亿 tokens）为单位**：≥0.001 B 保留最多 3 位小数、<0.001 B 按量级补到 6/9 位并去掉尾零；悬停显示精确到单个 token 的 B 值（9 位小数）与口径说明；标题旁注明开始统计时间。
  - 「调用指标」卡片（8 项 token 指标之下）：7 项——输入 token、输出 token、缓存命中率、换 key 转移率、换模型转移率、访问失败率、上游访问失败率——主值全部是**本日**，每项下方小字标明本小时/本月；token 用主面板同一套 B 单位，比率保留 1 位小数。口径：输入/输出取上游 usage 拆分（输入含缓存命中部分；Anthropic 形状把 cache_read / cache_creation 并入输入），缓存命中率 = 缓存命中 token / 输入 token；换 key / 换模型转移率 = 单次请求内曾换过 key / 换过上游模型的请求数 / 总请求数；访问失败率 = 最终返回 4xx/5xx 的请求 / 总请求；上游访问失败率 = 非 2xx 或网络/超时的上游尝试 / 上游总尝试（消费者主动断开不计）。分母为 0 时显示「—」，悬停给出计数与口径；旧 auto-router 缺 `metrics` 时显示「未提供调用指标」提示。
  - 「每日用量曲线」卡片（8 项指标之下）：内联 SVG 折线图，画近 30 天每日输入+输出 tokens（`usageSummary.daily`，每项 `{date, tokens}`，统计起点之前的日期为 `null`、曲线断开不补零）。按容器宽度重排坐标（ResizeObserver），纵轴取 1/2/2.5/5×10^n 整档并**统一以 B 标注刻度**（按刻度文字长度自动留出左边距），横轴 3–5 个日期刻度，悬停数据点看日期与精确 B 值；无数据或旧 auto-router 时显示占位提示。
  - 「剩余额度」：每个账号池一个 chip，取该池所有成员/窗口里剩余百分比最低者（最紧），显示 池名 + 窗口名 + 剩余 % + 数量（剩余 / 额度，有数量时）。
  - 「预计本月消耗额度」：每个账号池一个 chip，按窗口已用百分比随已过时间线性外推到重置时刻；优先取「本月」窗口，没有月度窗口的池退回最长周期窗口（7 天 / 本周优先，再 5 小时），chip 里写明所用窗口与预计已用 %（>100% 红色，≥85% 橙色）。没有 `usageSummary` 的旧 auto-router（如梨子实例尚未更新）时 token 指标显示「—」并提示需要更新 auto-router，额度 chip 仍可显示。
- 每个池一张卡片：头部是池名、池 id、账号数、已转发数和总并发条（只读额度池改为「只读额度」徽标）；成员行按四列排——身份（id + 端点/邮箱/已转发/最近成功）、状态胶囊（可用 / 冷却 N 秒 / 未读到 key）、并发条与 `占用 / 上限`、额度栅格。
- 额度栅格每个窗口一行：标签、剩余百分比条、剩余百分比、`剩余 / 额度`（仅当该成员有数量时显示）、重置时间。剩余 ≤30% 的条变橙、≤10% 变红并在汇总里计为额度告警；百分比统一是**剩余**（`100 - usedPct`）。重置时间兼容 ISO 与 unix 秒（SenseNova 上游返回的是秒字符串，旧版没显示出来）。
- 成员级错误不再挤在一行小字里：`lastError` 是红条「最近错误」，额度读取失败是黄条「额度读取」+ 原因；请求失败时保留上次快照并在顶部出「连接中断」横幅，没有快照时出错误态和检查命令。
- 响应式（容器查询）：>1260px 完整四列；≤1260px 收起额度数量列；≤1120px 成员行改成「身份+状态 / 并发 / 额度」堆叠；≤640px 与 ≤520px 继续收紧间距与列宽。

## 依赖的数据源

`GET http://127.0.0.1:<routerPort>/status`。由本插件宿主拉起的 Rust core 子进程提供（2026-12-27 已从旧 Node 服务切换；同端口 10003 / 10004）。
`<routerPort>` 由 GUI 的 `window.location.port` 决定：10001→10003、10002→10004（Linux，主实例与梨子实例），3080→10003（Windows，2026-12-15 起与 Linux 主实例共用 10003）；映射表在 `lib/client.js` 的 `ROUTER_PORT_BY_UI_PORT`。
auto-router 没跑时面板顶部显示「连不上 auto-router」，不影响 GUI 其余部分。

顶部 token 指标、折线图与调用指标读的是 `/status` 的 `usageSummary`（auto-router 2026-12-16 起提供，缺省时面板显示占位）：`{ unit: "tokens", hour, prevHour, today, todayForecast, yesterday, month, prevMonth, monthForecast, daily: [{ date, tokens|null }], trackingSince, metrics: { hour, today, month } }`（`trackingSince` 是台账实际覆盖起点，取记录起点与最早小时桶中较早者，不是进程启动/回填完成的时刻）。`metrics.hour/today/month` 各含 `inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheHitRate, requests, failedRequests, accessFailureRate, keySwitches, keySwitchRate, modelSwitches, modelSwitchRate, upstreamAttempts, upstreamFailures, upstreamFailureRate`，比率无分母时为 `null`。由 `~/.dsh/bin/auto-router-usage.mjs` 按小时桶累计并原子落盘（保留 120 天，足够覆盖本月 + 上月完整自然月与近 30 天曲线）；每次转发完成解析上游响应（SSE `data:` 行或非流式 JSON）的最后一次 `usage` 拆分 input/output/cacheRead/cacheWrite 并记录总量；探活请求的 usage 也计入 token，调用计数只统计消费者请求与上游尝试。

「额度 / 余额」列读的是 `/status` 里每个成员的 `usage` 字段：

- `opencode-go`：直接拿每把 key 调 `/inference/go/v1/usage`，显示 5 小时 / 本周 / 本月三个窗口的**剩余百分比**与重置时间。
- `open-design`：auto-router 从本机 Helium 的 CDP 端口（默认 9222，`browserCdpPort` 可调）取 cookie，
  读 `billing/snapshot`，显示 5 小时 / 7 天窗口的剩余 credits 与百分比，以及钱包余额；按 keyPrefix 自动匹配工作区。
- `sensenova`：走 CDP 读浏览器 `localStorage.access_token`（控制台实际用 `Authorization: Bearer`，不是 cookie；没有 token 时才退回 cookie）读 `tokenplan/pool-usage`，显示各积分池的 5 小时 / 7 天窗口。读取时会临时开一个不抢焦点的后台同源页，读完即关。
- `agy-cli`：不参与转发的只读外部额度源（`usageOnly: true` 成员，不在任何 `models[].pools` 里）。auto-router 调 `~/.local/bin/agy usage --json`，显示 Antigravity（Google AI Ultra）账号的 Gemini、Claude / GPT 两个模型组各自的周 / 5 小时剩余百分比与重置时间；不需要 API key，池标题只显示「只读额度」。
- `chatgpt-codex`：不参与转发的只读外部额度源（`usageOnly: true` 成员，池 `gptpro`）。auto-router 读 `~/.dsh/.credentials.yaml` 里 `llm-pi-ai/openai-codex` 的 OAuth 凭据（access / accountId / expires）调 `https://chatgpt.com/backend-api/wham/usage`，显示 ChatGPT Pro（Codex 订阅）的额度窗口（按 `limit_window_seconds` 命名，如 7 天 / 5 小时）、已用百分比、重置时间与套餐名；凭据缺失或过期时只显示原因（在 DSH 里用一次 openai-codex 即可刷新），不伪造数值。
- 读不到（浏览器未登录、登录态过期、key 不在当前登录账号下、CDP 端口没开）时该格只显示原因文本，不影响转发。

## 构建

```bash
cd dsh-extensions/plugins/dsh-key-pool
nub install --prefer-offline                 # 安装 TS 构建/测试 devDependencies
cargo build --release --manifest-path rust/Cargo.toml   # 构建 Rust core → rust/target/release/dsh-key-pool-core
./node_modules/.bin/tsdown                   # 构建宿主半边 lib/index.js + lib/index.d.ts（保留 lib/client.js）
```

`npm run build` 等价于 tsdown + cargo build --release。

## 自检

```bash
cargo test --manifest-path rust/Cargo.toml                                 # Rust 单元测试（图片压缩）
./rust/target/release/dsh-key-pool-core --config ~/.dsh/bin/auto-router.json --selftest   # 不联网、不写生产路径
node tests/selftest.cjs && node --test tests/host.test.mjs                # 浏览器面板契约 + 宿主 supervisor
```

Rust `--selftest` 覆盖：配置/隔离/快照形状、分类函数（402/429/tpm/reset/usageResetHint/400 切号/403 HTML）、
会话哈希与注入壳剥离、NUL 清洗、媒体模态、usage 归一化与 SSE tap、台账 summary/落盘回读、图片压缩预算、探活默认策略。

## 端口映射（`lib/client.js` 的 `ROUTER_PORT_BY_UI_PORT`）

| GUI 端口 | router 端口 |
|---|---|
| 10001（主实例） | 10003 |
| 10002（梨子实例） | 10004 |
| 3080（Windows web） | 10003 |

## 迁移（2026-12-27 已切换）

- 旧 `auto-router*.mjs` 与 `dsh-auto-router.service` / `lizi-auto-router.service` 已删除/停用；路由由本插件宿主（随 dsh-web / lizi-dsh）拉起 Rust core 子进程，崩溃退避重启。
- 路径按 `DSH_HOME` 解析：主实例 `~/.dsh`，lizi 实例 `/home/sx/projects/lizi-ai/home`（配置、台账、state/pins 都在各自 home 下）；Windows 由 `profiles/web/cordis.patch.windows.toml` 把 `configPath` 指到 `bin/auto-router.windows.json`。
- 改配置生效：杀 core 子进程让插件重拉（`api-pool-retry.py` 已如此），或重启宿主；`api-pool-watchdog.py` 已改为只巡检不重启 router。

## 安装

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加
   `"dsh-key-pool": "link:../../../projects/MyAI/dsh-extensions/plugins/dsh-key-pool"`，
   并在 `dsh.profile.bundles` 里加 `"dsh-key-pool"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. `systemctl --user restart dsh-web.service`

## 出处

- slot 注册写法照 `dsh-task-manager`（`src/client/index.tsx` 的 `sidebar.panellist` / `main` 双注册）。
- 「宿主薄桥接 + 子进程 core」的包形态照 `dsh-llm-retry-schedule`；Rust core 从 `~/.dsh/bin/auto-router.mjs` 逐模块移植。
- 面板数据模型来自原 auto-router 的 `/status` 契约（Rust core 保持同形）。