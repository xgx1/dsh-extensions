# 生产切换清单：dsh-task-manager Rust 核心

状态：Rust 核心生产切换已于 2026-12-04 在生产（3080）完成；保留本清单作为后续升级、重装或新机部署的核对步骤。以下每一步都在生产检出 `dsh-extensions/` 与 `~/.dsh` 上执行，逐条可验证。

## 前置：确认要切什么

改动在 `dsh-extensions-dev` 仓的 `dev` 分支（8 个提交，与 `main` 线性可 fast-forward）：

```sh
git -C /home/sx/projects/MyAI/dsh-extensions log --oneline origin/main..origin/dev
# b4673c0 docs(task-manager): README 说明租约模型与测试矩阵
# 9a710d4 perf(task-manager): 进程级核心租约，一个状态目录只跑一个子进程
# ff3b0c6 test(task-manager): host bundle 入口测试（headless 审计结论 #2 的缺口）
# 56f6123 test(task-manager): tools-entry 挂载测试（真实核心 + 假 ctx）
# f7de8a7 test(task-manager): 补工具注册胶水 7 项 + 真实 spec 过 defineTool 的验收测试
# 0f9c8a7 refactor(task-manager): 业务逻辑全部下沉到 Rust 核心，TS 只留 DSH 边界
# 3f5fc4f fix(sidebar-taskbar): 侧车启动失败时报出二进制路径
# cfb0778 feat(sidebar-taskbar): 子 agent 在跑时主会话保持运行中 + 宿主持久化改 Rust 侧车
```

前两个提交（sidebar-taskbar）与本插件无关，已经在 dev 上；合并时一起快进即可。

## 步骤 1 — 合并到 main 并推送

```sh
cd /home/sx/projects/MyAI/dsh-extensions
git fetch origin
git checkout main && git pull --ff-only origin main
git merge --ff-only origin/dev      # 已确认 main 是 dev 的祖先，纯快进
git push origin main
```

验证：`git log --oneline -1` 应为 `b4673c0`（或其后），且 `ls plugins/dsh-task-manager/rust/src` 有 16 个 .rs 文件。

## 步骤 2 — 构建 Rust 核心（生产检出里必须有这个二进制）

```sh
cd /home/sx/projects/MyAI/dsh-extensions/plugins/dsh-task-manager
npm run rust:build      # = cargo build --release --manifest-path rust/Cargo.toml
ls -la rust/target/release/dsh-task-manager-core
```

验证：文件存在且可执行（约 5.4 MB）。**跳过这一步插件会报 `CORE_MISSING` 并把原因写到 stderr**，前端所有 `/plugins/dsh-task-manager/*` 路由会 500。

> `rust/target/` 已在 `.gitignore` 里，所以二进制不会进仓库；每台机器要自己跑一次 `rust:build`。也可以用 `DSH_TASK_MANAGER_CORE_BIN` 指向别处的二进制。

## 步骤 3 — 生产 profile 无需改动（link 已指向 dsh-extensions）

```sh
grep dsh-task-manager ~/.dsh/profiles/web/package.json
# "dsh-task-manager": "link:../../../projects/MyAI/dsh-extensions/plugins/dsh-task-manager"
```

这一步只是核对：生产的 `link:` 本来就指向 `dsh-extensions`（dev 侧才改成 `dsh-extensions-dev`）。**若输出里出现 `dsh-extensions-dev`，先改回来再继续。**

## 步骤 4 — 重启生产实例

```sh
systemctl --user restart dsh-web.service
```

⚠️ 这会中断当前 3080 上的对话。选一个没有在跑任务的时刻。

验证（重启后 10 秒内）：

```sh
journalctl --user -u dsh-web.service --since '-2min' --no-pager | grep -E 'task-manager-core|task tools are unavailable'
# 期望：恰好一行 '[task-manager-core] [core] stdio rpc up, state dir /home/sx/.dsh/task-manager'
# 期望：没有 'task tools are unavailable'
pgrep -c -f 'target/release/dsh-task-manager-core'    # 期望：1
```

## 步骤 5 — 端到端验证

```sh
cd /home/sx/projects/MyAI/dsh-extensions/plugins/dsh-task-manager
DSH_WEB_TOKEN=$(cat ~/.dsh/.web-token) node --experimental-strip-types tools/tm-e2e.ts http://127.0.0.1:3080
```

期望最后一行 `PASS 端到端链路通了`。这个工具只碰自己建的卡，失败也会尽力删掉。

## 步骤 6 — 数据库兼容性（只读确认，不改）

```sh
ls -la ~/.dsh/task-manager/task-manager.db*
# 期望：task-manager.db 存在；重启后 -wal 变小（stdin EOF 触发 wal_checkpoint(TRUNCATE)）
```

旧 `tasks.json` / `captains.json` / `console.json` / `settings.json` **保持原样不动**——Rust 首次打开时已幂等导入并写了 `meta['legacy-import']` 标记，旧文件是迁移证据。

兼容性已经在测试里证明：`store.rs` 的 `compat_open_copy_of_production_task_manager_db_readonly` 复制 `~/.dsh/task-manager/` 的活库（连同 `-wal`/`-shm`）打开并读完全部四类文档，`cargo test --lib store::` 里就能看到它通过。切换前跑一次这条命令即可确认生产库可读。

## 回滚

```sh
cd /home/sx/projects/MyAI/dsh-extensions
git checkout main && git reset --hard c886c35    # 合并前的 main
systemctl --user restart dsh-web.service
```

数据库不需要回滚：Rust 写的是同一套 `docs(kind, body)` 表结构，旧 TS 版读得动（`store.rs` 的 STRICT DDL 与旧 Turso schema 平行，没有破坏性迁移）。旧 JSON 也在。

## 合并前必须知道的三件事

1. **`~/.dsh` 与 `~/.dsh-dev` 的配置层与这次改动无关**，不需要同步；只有 `dsh-extensions` 仓要合并。
2. **二进制不在仓库里**，每台机器（含未来的新机器）都要 `npm run rust:build`。README 的「安装」节写了这条。
3. **`regex` 已从 `[dependencies]` 降为 `[dev-dependencies]`**（只在 `render.rs` 的测试里用）。生产构建的依赖树更小，`cargo build --release` 不再报 unused。
