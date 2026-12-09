# dsh-tool-rust-ptc

空白预设（`blank`）挂载的唯一工具 `run_rust`：编译并运行一段模型自己写的 Rust 程序。

- 程序落 `<workspace>/.dsh/rsptc/src/main.rs`，`Cargo.toml` 首次创建后不再覆盖（模型可以自己加依赖）。
- 编译产物落 `~/.cache/rsptc/<工作区hash>/`（`CARGO_TARGET_DIR`），不污染项目仓库。
- 能力来自 `std`：模型在同一次运行里批量新建/修改/删除文件、遍历目录替换内容、跑别的程序，输出一次返回。
- `op:"read"` 回读当前程序源码。
- 无依赖、无构建步骤（纯 ESM JS）。

护栏：build 180 秒、run 600 秒超时，合并输出上限 64 KiB，cwd 固定工作区根。

shortcut: 单文件 `src/main.rs`（不支持多模块），需要拆分模块时再扩 `write` 多文件与 `mod` 目录。
