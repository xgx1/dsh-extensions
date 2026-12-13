---
name: gpui-wayland-seat
description: 自建/源码构建的 GUI 应用「鼠标点不动、键盘正常」时，定位并修复 Wayland 多 seat 抢指针（niri fork 的 agent-0 假 seat + GPUI 后到 seat 覆盖）。触发词：点不动、按钮没反应、鼠标失效、指针事件 0 条、注入点击却有效、GPUI、gpui_linux、wl_seat、multi seat。
---

# 自建应用「点不动」：Wayland 多 seat 抢指针

## 什么时候用

自建或源码构建的 GUI 应用（GPUI/Zed 系最常见）鼠标完全没反应、键盘正常，换到 agent 桌面里注入点击却能点动。本机 niri fork 为 scoped-input 广播了假 seat `agent-0`；凡是「每枚 wl_seat 都 bind、后到覆盖先到」的 toolkit 都会 release 掉 seat0 的 pointer，物理点击全丢。ghostty、helium 不中招。

## 一、先判定是不是这个病（3 分钟）

```bash
WAYLAND_DEBUG=1 <app> 2> ~/.dsh/tmp/app-wayland.log &
sleep 3; kill %1
grep -c '-> wl_registry#.*bind(.*"wl_seat"' ~/.dsh/tmp/app-wayland.log   # >1 即中招
grep -c 'wl_pointer#.*\.\(enter\|motion\)' ~/.dsh/tmp/app-wayland.log # 中招时为 0
```

- `->` 是客户端请求，无前缀是服务端事件；别把 `wl_seat#..capabilities` 当绑定。
- 假 seat 来源：`/mnt/Video2/System/repos/niri/src/niri.rs:2443` 附近 `seat_state.new_wl_seat(&display_handle, SEAT_NAME)`，`SEAT_NAME = "agent-0"`（`src/agent_seat.rs:35`）。scoped 输入要用它，**别删 niri 的 seat，改客户端**。

## 二、GPUI 的修法（两处，`crates/gpui_linux/src/linux/wayland/client.rs`）

checkout：`/home/sx/.cargo/git/checkouts/zed-a70e2ad075855582/c7bea34`（hoja 的 pin 是 `c7bea343838f42b4c14151393e41f0bbe033c95e`）。别的项目先看 `Cargo.lock` 里 gpui_linux 的 source：registry 版不在这个目录。`zed-495715069d3a4b7f/e0931d5` 不是 hoja 用的，别改错。

1. 启动枚举 global（约 1015 行）——首枚 seat 胜出：

```rust
"wl_seat" if seat.is_none() => {
    seat = Some(globals.registry().bind::<wl_seat::WlSeat, _, _>(
        global.name, wl_seat_version(global.version)?, &qh, ()));
}
```

2. `Dispatch<wl_registry>` 的 Global 分支（约 1615 行）——后到的 seat 不理：

```rust
"wl_seat" => {}   // 原来会 release 旧 seat 再 bind 新的，正是丢指针处
```

改完必须 `cargo clean -p gpui -p gpui_linux --release`，否则 git checkout 里的代码不会重编。

## 三、重编与安装（以 hoja 为例）

```bash
cargo clean -p gpui -p gpui_linux --release
CARGO_TARGET_DIR=/home/sx/.cache/hoja-target cargo build --locked --release -p hoja
install -m 755 <target>/release/hoja ~/.local/bin/.hoja.new && mv -f ~/.local/bin/.hoja.new ~/.local/bin/hoja
```

直接 `cp` 覆盖运行中的二进制会 `Text file busy`，用 install 到临时名再 mv。

## 四、验收

日志里 `bind(... "wl_seat")` 只剩 1 次（seat0）；`wl_pointer#…enter/motion` 计数非 0；物理点一次能选中。

## 五、这台机器上的其他 gpui 程序

| 程序 | gpui 来源 | 改哪里 |
|---|---|---|
| hoja | git checkout（上面那条） | 改 checkout，注意 pin |
| `/mnt/Video2/ps-tool/rust/crates/pstool-gpui` | crates.io `gpui = "0.2.2"`，已 `[patch.crates-io]` 到 `rust/vendor/gpui` | 改 `rust/vendor/gpui/…/wayland/client.rs`（已是首枚 seat 胜出），别去改 registry 副本 |
| `/home/sx/projects/skwir` | vendor/zed（path 依赖，应用已卸载） | `vendor/zed/crates/gpui_linux` |

非 GPUI 的 toolkit 多数首枚 seat 胜出或按 seat 分发——先做第一步判定，别盲改。

## 六、坑

- **补丁困在 `~/.cargo/git` checkout 里**：`rm -rf ~/.cargo/git`、换 rev、换机器都会丢。长期做法是把 checkout 建成 `/home/sx/projects/zed-fork` 本地 git 仓，各项目改 `git = "file:///home/sx/projects/zed-fork", rev = <fork sha>`（只 patch gpui_linux 会出两套 gpui 类型，必须整个 checkout）。
- 抓图：BASH_ENV 把 `WAYLAND_DISPLAY` 指到 agent 桌面，生产屏要 `WAYLAND_DISPLAY=wayland-1 grim`；单窗用 `NIRI_SOCKET=/run/user/1000/niri.wayland-1.1781.sock scoped-shot <win> <png>`。
- uinput 合成指针会反复翻开 niri overview，用 `niri msg action toggle-overview` 关（该 fork 无 `niri msg overview`）。
- `niri msg pick-window` 长时间无输出只说明「窗口内没有输入」，不等于投递链路坏。
