# dsh-llm-retry-schedule

DSH 宿主插件：**可配置的模型请求重试预算**（重试次数 + 每次重试等多久），挂在 agent loop 的 `agent/request-finish` 恢复扩展点上，用 `prepend: true` 抢在官方 `@deepseek-ai/dsh-llm-retry` 之前接管失败请求。纯 profile-bundle 覆盖层，**零官方源码修改**，也不禁用官方任何一行——官方 `llm-retry` 仍挂载在下面，接住本插件让出去的一切。

核心配置校验、规范 `policyKey` 编码、阶梯/抖动延迟计算、`Retry-After` 上限裁剪及按 `(sessionId, provider)` 隔离的重试状态机全部实现在 Rust 核心（`rust/`，`dsh-llm-retry-schedule-core`，stdio NDJSON 侧车进程）；TypeScript 层（`src/core.ts`、`src/index.ts`）仅保留 DSH Cordis 生命周期边界、可取消等待与会话事件写入。

## 为什么需要它

官方 `llm-retry` 的退避是**一条指数曲线**：默认 `maxRetries: 5`、`initialDelayMs: 500`、`maxDelayMs: 10000`，即 500ms → 1s → 2s → 4s → 8s。provider 侧一抖（限流、`engine is not available temporarily` 之类的 500、代理 403/超时），整轮对话在十几秒内就判死。

本机实测（2026-09-20 的会话 `session-7d2915dc`，turn 15 step 2）：

| retry | 官方延迟 |
|---|---|
| 1 | 464 ms |
| 2 | 965 ms |
| 3 | 2092 ms |
| 4 | 3609 ms |
| 5 | 8627 ms |
| — | **turn/end，整轮失败** |

指数曲线在“长时间抖动”这一档完全不够用：它把预算烧在前几秒，然后放弃。本插件把它换成**阶梯表**——前几次等短一点，之后稳住 10s，再之后 60s 兜底，总预算给到 1000 次（≈ 十几小时），让开发过程不用因为 provider 抽风而重发。

## 架构分工

- `rust/`（`dsh-llm-retry-schedule-core`）：Rust 2024 核心引擎与 1 MiB 有界 stdio NDJSON 协议循环，独占配置校验、`policyKey`、`compute_delay_ms`、`RetryEngine` 状态机与 `llm/retry` / `llm/retry-started` 载荷构建。
- `src/core.ts`：加固版 stdio NDJSON 客户端（`RetryCoreClient`），管理子进程生命周期、单 `stdin.once('error')`、超时、崩溃重拉与策略重放、优雅 `close -> SIGTERM -> SIGKILL` 关闭，并支持 `CARGO_TARGET_DIR` 与 Windows `.exe`。
- `src/index.ts`：薄 Cordis 插件入口（`async apply`），加载时调用 Rust `configure` 校验策略，在单一 `ctx.effect` 内管理 `agent/request-finish`（`prepend: true`）、`session/event`、`session/disposed` 监听与侧车关闭。

## 默认策略

| 项 | 默认值 | 说明 |
|---|---|---|
| `maxRetries` | `1000` | 每个 step 内本插件愿意重试的次数，用完就交回链路 |
| `schedule` | `[{1,5000},{5,10000},{20,60000}]` | 阶梯表：重试 1–4 等 5s，5–19 等 10s，20 及以后每次等 60s |
| `retryableCodes` | 未设（见下） | 显式设置后才覆盖 provider 路由声明的可重试码 |
| `jitterRatio` | `0` | 0 = 严格按表；>0 时在每档上下按比例抖动 |

可重试码的来源优先级：**行内 `retryableCodes` > provider 路由 `retryPolicy.retryableCodes` > 内置默认** `EMPTY_RESPONSE / INVALID_TOOL_ARGUMENTS / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / QUOTA`（与 `dsh-llm` 的默认策略一致）。

## 机制

- 监听 `agent/request-finish`（waterfall），注册时 `prepend: true` → 是链上**最外层**监听器，先于官方 `llm-retry` 拿到失败。`reason.kind` 不是 `error` / `aborted` 的正常结束直接交给下游，不查询重试核心。
- 归属本插件的失败：**durable 先行**——由 Rust 核心产出 `llm/retry` 与 `llm/retry-started` 载荷，TS 先写 `llm/retry` 会话事件（含 `retryId / retry / maxRetries / delayMs / failure`），再做可被取消的等待，等完复检 `fusedSignal.aborted` 并写 `llm/retry-started`，然后返回 `{ kind: 'retry' }`。事件形状与官方完全一致，Web Chat 的「模型重试」行照旧渲染。
- 让出（调用 `next()`）的三种情况：失败码不在有效集合里；本 step 的重试预算用尽；provider 路由配了 `mode: 'always'`（先让官方策略表态，它不要才由本插件接手——这样上下文溢出压缩、图片卸载恢复仍归它们各自的 owner）。
- **计数作用域**：Rust 核心按 `(sessionId, provider)` 独立计数（`HashMap`，无 JS 原型键风险）；只在 `step/start`、`step/end`、`turn/end` 或 `session/disposed` 归零。
- **`Retry-After`**：provider 明确给了 `providerRetryAfterMs` 且不超过本表最长档（默认 60s）时按它等；超过就用阶梯表，避免一条 Retry-After 把一轮卡死。
- **可取消**：turn 的 abort 与插件卸载都会打断等待；被打断时返回 `undefined`（不重试），与官方语义一致。
- 配置非法（未知字段、非递增阶梯、非正延迟、抖动越界、非普通对象）**在加载时抛错**，不让一行错配置静默降级。

## 配置与安装

行插入由本包的 `cordis.patch.yml` 完成（bundle 层），默认值已写在里面：

```yaml
- insert:
    - id: llm-retry-schedule
      name: 'dsh-llm-retry-schedule'
      config:
        maxRetries: 1000
        schedule:
          - fromRetry: 1
            delayMs: 5000
          - fromRetry: 5
            delayMs: 10000
          - fromRetry: 20
            delayMs: 60000
```

要改默认值，**不要改本包的 patch**，在 profile 自己的 `~/.dsh/profiles/web/cordis.patch.yml` 里按 id 覆盖（用户层最后应用、优先级最高，且改了立即热加载）：

```yaml
- id: llm-retry-schedule
  config:
    maxRetries: 200
    schedule:
      - fromRetry: 1
        delayMs: 3000
      - fromRetry: 3
        delayMs: 30000
```

安装（本机通用流程，`web` 换成目标 profile）：

```bash
cd <path-to>/dsh-llm-retry-schedule
nub install --prefer-offline && nub run build   # 产出 lib/index.js 与 rust/target/release/dsh-llm-retry-schedule-core
dsh plugin --profile web add link:<path-to>/dsh-llm-retry-schedule
# 再把 "dsh-llm-retry-schedule" 追加进 <DSH_HOME>/profiles/web/package.json 的 dsh.profile.bundles
dsh --profile web --dump-config | grep -A6 llm-retry-schedule   # 离线确认组合结果
```

`dsh plugin` 只负责包依赖操作（`nub`），**不会**替你选 bundle；`dsh.profile.bundles` 必须自己加（或走 Web 侧栏 Plugins 页 / `plugin_manager` 工具）。base 层开了 HMR，所以配置改动即时生效；插件装卸由 loader 管理，无需重启 `dsh-web.service`。

卸载：从 `dsh.profile.bundles` 移除该包名（或整行 `disabled: true`），再把依赖 `nub remove` 掉即可——官方 `llm-retry` 从头到尾都在，卸载后行为立刻回到指数退避。

## 验证

```bash
nub run rust:test && nub run rust:clippy && nub run build && nub run typecheck && nub run test
```

测试分 Rust 与 TS 四层，全部驱动真实编译产物：

- `rust/tests/core_tests.rs` & `rust/tests/cli.rs`：Rust 核心单测与真实二进制子进程 NDJSON 测试（配置校验、规范 `policyKey`、抖动/边界、`__proto__` 隔离、1 MiB 限长、非法 UTF-8、EOF/close 退出 0）。
- `tests/schedule.test.ts`：通过 `RetryCoreClient` 驱动真实 Rust release 二进制验证阶梯表解析、边界、抖动、非法配置拒绝、超时/重拉/优雅关闭。
- `tests/retry.test.ts`：假 ctx 上的监听器契约——prepend 选项、事件字段、预算耗尽委托、非可重试码委托、`Retry-After`、abort 中断、按 step 归零、HMR 卸载。
- `tests/integration.test.ts`：**真** agent loop + LLM runtime + session store + 真实 Rust 核心，脚本化 adapter 造失败，验证单次重试、QUOTA、21 连败阶梯、`maxRetries: 2` 预算耗尽、`AUTH` 终结以及与官方 `llm-retry` 同挂优先级。

## 已知限制

- 计数与 `retryId` 只存在于进程内：profile 热重载或侧车重拉会从 retry 1 重新开始（等待档位退回 5s），不会丢日志也不会重复写事件。
- provider 路由若显式配了 `mode: 'always'`，本插件让官方策略先表态；若下游无人接管，则回落到本插件自身的可重试码集合与 `maxRetries` 预算（不会越过 `maxRetries` 或绕过可重试码检查）。
- 预算用尽后交回链路，官方 `llm-retry` 可能再补几次它自己的重试（默认 5 次、500ms 起）——这是刻意的，用来保留上层策略的最后兜底。
