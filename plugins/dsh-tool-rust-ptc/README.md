# dsh-tool-rust-ptc

空白预设（`blank`）挂载的唯一工具 `run_rust`：编译并运行一段模型自己写的 Rust 程序。

- 程序落 `<workspace>/.dsh/rsptc/src/main.rs`，`Cargo.toml` 首次创建后不再覆盖（模型可以自己加依赖）。
- 编译产物落 `~/.cache/rsptc/<工作区hash>/`（`CARGO_TARGET_DIR`），不污染项目仓库。
- 能力来自 `std`：模型在同一次运行里批量新建/修改/删除文件、遍历目录替换内容、跑别的程序，输出一次返回。
- `op:"read"` 回读当前程序源码。
- 无依赖、无构建步骤（纯 ESM JS）。
- 空白性：预设只能“加”不能“减”，插件在挂载时和每个会话建立时各取一次全部工具名，`restrict({ deny: [除 run_rust 外全部] })`。实测用 `session/create` + `session/prompt` 走宿主 API 自测：blank 会话 `request/header` 的工具从 109 枚/108,308 字符降到 **1 枚 `run_rust` / 1,099 字符**，且一次调用完成批量建/改/删文件 + 跑子程序。
- 宿主注入（AGENTS.md 17.5k、openviking 记忆 19.8k、Ponytail hook 3.4k、运行时上下文 269 字符）不再进模型：`suppressRuntimeContext()` 收可选上下文，`working-directory:current` 用空文本影子盖掉，`agent/pre-step` 的 prepend 监听只留 `source.kind === 'user'` 的消息。实测 2026-12-11 17:12 的空白会话首条 user 消息 91 字符（就是人打的那句）。
- 剩下的系统提示来自宿主 **section**（Timeline 计划纪律、每个 MCP 服务的说明、CUA 用法…），`tools.restrict` 只管工具、管不到文本：本插件注册一个 `complete: true` 段，装配只保留它自己，空白会话的系统提示就只剩一句 + `run_rust` 的 schema。

护栏：build 180 秒、run 600 秒超时，合并输出上限 64 KiB，cwd 固定工作区根。

shortcut: 单文件 `src/main.rs`（不支持多模块），需要拆分模块时再扩 `write` 多文件与 `mod` 目录。
