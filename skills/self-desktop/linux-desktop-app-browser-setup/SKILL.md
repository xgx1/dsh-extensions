---
name: linux-desktop-app-browser-setup
description: "桌面客户端（微信/QQ）、文件选择器门户、文件管理器与浏览器的选型、配置与验收清单。"
---

## 适用场景
在 Linux（niri/Wayland）桌面环境下选型、迁移、配置即时通讯客户端、文件选择器门户、文件管理器与浏览器，并需要验收是否真正可用时。

## 要点与步骤

### 即时通讯客户端（微信 / QQ）
1. 安装最新、最完整的官方 Linux 原生版本，不使用第三方/封装客户端。
2. 文件选择器走后端自建的门户链路：`niri-portals.conf` 设 `FileChooser=hoja;` → `hoja-portal` → `hoja --pick`；不接受退回 kde/gtk 兜底。若只需对特定应用生效，给 `hoja-portal` 加 app_id 白名单。
3. 若拖拽接收不满足要求（Wayland 弱拖放、且 niri 的 Xwayland 不桥接 X11↔Wayland 拖拽，`--ozone-platform=x11` 也无效），则该客户端拖拽场景改在纯 Windows 环境运行。
4. 验收三项：能正常打开文件选择器；从其他文件资源管理器拖入文件能接收；复制粘贴正常。
5. 遇到「彻底修改」类要求：先备份数据，再一次性把清理与修复全部做完（去壳迁移聊天数据、删失效桌面项、改门户配置）。

### 文件管理器
- 选型约束：Rust 实现 + Windows/Linux 双平台 + 图片直接预览（缩略图 + 选中后面板预览），不依赖外部工具兜底。
- 本机 yazi 位于 `/usr/bin/yazi`，配置在 `~/.config/yazi`。
- 仅支持 Linux 的 GUI 文件管理器可走源码构建并在 Wayland 下实测。
- 终端预览依赖需齐备：fd、ripgrep、fzf、ffmpeg、7zip、poppler、imagemagick；缺 zoxide、chafa 需补齐。

### 浏览器
- 偏好最新 Chromium 分支、本月内更新过、尽量开启实验特性、更省资源；仅保留在用的浏览器与 Google Chrome，其他（Firefox、Zen 等）卸载。
- 更换浏览器时整体迁移旧 Chrome 数据：密码、Cookie、历史记录、自动填充、插件与站点数据、设置。
- 访问境外站点统一走指定专用浏览器方案，不用 Google Chrome。
- 打开网页链接调用系统默认浏览器（如 `Process.Start` + `UseShellExecute=true`），不硬编码 Playwright 自带 Chromium。
- 网页操作优先在浏览器内模拟点击，不用桌面级真实输入驱动；登录/接管受阻时助手自行想办法解决，不先向用户索要会话或授权；浏览器内文件拖拽需真实可用。

### 其他桌面偏好
- 桌面背景为纯黑纯色，非深灰或其他底色。

## 检查清单
- [ ] 客户端为最新官方原生版本，三项验收全部通过
- [ ] 门户链路确认为 hoja，未被 kde/gtk 兜底
- [ ] 拖拽场景在满足要求的环境运行
- [ ] 文件管理器满足 Rust + 双平台 + 内置图片预览
- [ ] 终端预览依赖清单无缺失
- [ ] 浏览器版本最新、实验特性开启、旧浏览器已卸载、数据已迁移
- [ ] 链接调用系统默认浏览器，网页操作用浏览器内点击
- [ ] 桌面背景为纯黑
