# dsh-tool-rust-ptc

空白预设（`blank`）挂载的唯一工具 `run_rust`：一次调用带一串 `ops`，按顺序执行，失败即停。

- 程序常驻 `~/.dsh/rust_run/`，是**真 cargo crate**（可多文件、可自己加依赖）；进模式时只补缺（`Cargo.toml`、`src/main.rs`），已存在一个字节都不动。
- 五个 op：`read` / `write` / `edit` / `list`（相对路径以 crate 为基准，绝对路径照给）/ `run`（`cargo build` 后执行 `target/debug/rust_run`，**cwd = 会话工作区**）。
- 程序里 `std::fs` / `std::process` 不设沙箱，整机可碰——批量建/改/删/遍历/跑别的程序都写在程序里，一次运行做完。
- 错误以结果文本返回（`构建失败，退出码=N` + rustc 诊断、`未找到要替换的原文`、`构建超时（240 秒）`…），不抛异常，不打断整轮。
- **长输出投影**：`run` 的完整输出落 crate 里的 `out/run.log`，返回只给前 40 行 + 后 60 行与总行数；`read` 支持 `from`/`to` 行段翻页取回中间部分（`clip` 仍按 64 KiB 兜底）。宿主那个 `tool-result-pruner` 只在压缩触发时才裁剪，平日不看这条路的。
- **模型可见文案全中文**：`blank:prompt`、工具描述、参数描述、结果与错误一律中文；只有 `op` 名（read/write/edit/list/run）与字段名保持英文标识符。
- **不重复**：系统提示只有两行——「只有一个工具 `run_rust`」和「常用逻辑固化成函数或模块，下次直接调用」；ops 名、路径基准、run 的 cwd、失败即停全在工具描述里，不两边都说。自检断言两者互不重叠（`prompt.length < 120` 且不得出现 ops 名）。
- 构建产物落 `~/.cache/rust_run/target`；`~/.dsh/.gitignore` 忽略 `rust_run/`。
- 空白性：`tools.restrict` 关掉除 `run_rust` 外的全部工具；`complete: true` 段收掉宿主所有 section；`agent/pre-step` 只留 `source.kind === 'user'` 的消息。实测：`agent-preset-registry` harness 里宿主平面 6 段/1 工具 → blank 1 段/`run_rust`；真实会话 `session-d8f7aa25` 的 `request/header` 只有 `run_rust`，system 只有 `blank:prompt`（236 字符）。
- 自检：`node selfcheck.mjs`（五种 op 一次调用、失败即停、`run` 的 cwd 是工作区）。

护栏：build 240s / run 600s / 单次输出 64 KiB 截断。

shortcut: 共享 crate 没有并发控制，两个空白会话同时写同一个 `src/main.rs` 会互相覆盖（ADR-0019 已记录并接受）。
