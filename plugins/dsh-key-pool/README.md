# dsh-key-pool

DSH 侧边栏的「API 池」面板：把本地 auto-router（`~/.dsh/bin/auto-router.mjs`）
里每个模型账号池的实时状态显示出来——每 key 并发占用、冷却倒计时、已转发请求数、最近成功时间、
上游额度读数（每窗口剩余百分比/重置时间、余额或积分，每 10 分钟由 auto-router 刷新，`usagePollMs` 可调）、最近错误。

## 形态

- 宿主半边（`lib/index.js`）是空载入壳：面板数据由浏览器直接向 auto-router 取，宿主不注册服务或路由。
- 浏览器半边（`lib/client.js`）手写 CJS，走 shell 的 `window.__ModuleLoader__` 契约，只依赖 `react`。
  没有构建链：宿主按请求读插件文件，改完 `lib/client.js` 刷新页面即生效（无需重启 `dsh-web`）。
- 注册两个 slot：`sidebar.panellist`（侧边栏「API 池」图标，order 14）与 `main`（主面板，key `key-pool`）。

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

`GET http://127.0.0.1:<routerPort>/status`，由 `dsh-auto-router.service` 提供（见 `~/.dsh/bin/auto-router.mjs`）。
`<routerPort>` 由 GUI 的 `window.location.port` 决定：10001→10003、10002→10004（Linux，主实例与梨子实例），3080→10003（Windows，2026-12-15 起与 Linux 主实例共用 10003）；映射表在 `lib/client.js` 的 `ROUTER_PORT_BY_UI_PORT`。
auto-router 没跑时面板顶部显示「连不上 auto-router」，不影响 GUI 其余部分。

顶部 token 指标、折线图与调用指标读的是 `/status` 的 `usageSummary`（auto-router 2026-12-16 起提供，缺省时面板显示占位）：`{ unit: "tokens", hour, prevHour, today, todayForecast, yesterday, month, prevMonth, monthForecast, daily: [{ date, tokens|null }], trackingSince, metrics: { hour, today, month } }`（`trackingSince` 是台账实际覆盖起点，取记录起点与最早小时桶中较早者，不是进程启动/回填完成的时刻）。`metrics.hour/today/month` 各含 `inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheHitRate, requests, failedRequests, accessFailureRate, keySwitches, keySwitchRate, modelSwitches, modelSwitchRate, upstreamAttempts, upstreamFailures, upstreamFailureRate`，比率无分母时为 `null`。由 `~/.dsh/bin/auto-router-usage.mjs` 按小时桶累计并原子落盘（保留 120 天，足够覆盖本月 + 上月完整自然月与近 30 天曲线）；每次转发完成解析上游响应（SSE `data:` 行或非流式 JSON）的最后一次 `usage` 拆分 input/output/cacheRead/cacheWrite 并记录总量；探活请求的 usage 也计入 token，调用计数只统计消费者请求与上游尝试。

「额度 / 余额」列读的是 `/status` 里每个成员的 `usage` 字段：

- `opencode-go`：直接拿每把 key 调 `/inference/go/v1/usage`，显示 5 小时 / 本周 / 本月三个窗口的**剩余百分比**与重置时间。
- `open-design`：auto-router 从本机 Helium 的 CDP 端口（默认 9222，`browserCdpPort` 可调）取 cookie，
  读 `billing/snapshot`，显示 5 小时 / 7 天窗口的剩余 credits 与百分比，以及钱包余额；按 keyPrefix 自动匹配工作区。
- `sensenova`：走 CDP 读浏览器 `localStorage.access_token`（控制台实际用 `Authorization: Bearer`，不是 cookie；没有 token 时才退回 cookie）读 `tokenplan/pool-usage`，显示各积分池的 5 小时 / 7 天窗口。读取时会临时开一个不抢焦点的后台同源页，读完即关。
- `agy-cli`：不参与转发的只读外部额度源（`usageOnly: true` 成员，不在任何 `models[].pools` 里）。auto-router 调 `~/.local/bin/agy usage --json`，显示 Antigravity（Google AI Ultra）账号的 Gemini、Claude / GPT 两个模型组各自的周 / 5 小时剩余百分比与重置时间；不需要 API key，池标题只显示「只读额度」。
- 读不到（浏览器未登录、登录态过期、key 不在当前登录账号下、CDP 端口没开）时该格只显示原因文本，不影响转发。

## 安装

1. `~/.dsh/profiles/web/package.json` 的 `dependencies` 加
   `"dsh-key-pool": "link:../../../projects/MyAI/dsh-extensions/plugins/dsh-key-pool"`，
   并在 `dsh.profile.bundles` 里加 `"dsh-key-pool"`。
2. `cd ~/.dsh/profiles/web && nub install --prefer-offline`
3. `systemctl --user restart dsh-web.service`

## 自检

```bash
node tests/selftest.cjs   # 校验模块契约、两个 slot 的注册形状、样式令牌约束与总览聚合函数（token 格式化 / 最紧窗口 / 周期外推），不需要浏览器
```

## 出处

- slot 注册写法照 `dsh-task-manager`（`src/client/index.tsx` 的 `sidebar.panellist` / `main` 双注册）。
- 「宿主空壳 + 浏览器真身」的包形态照 `dsh-dracula-theme`。
- 面板数据模型来自 `~/.dsh/bin/auto-router.mjs` 的 `/status` 契约。
