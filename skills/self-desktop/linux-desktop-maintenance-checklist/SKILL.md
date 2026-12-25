---
name: linux-desktop-maintenance-checklist
description: "本机 Linux 桌面维护与助手操作规范：RGB 关灯、打印机诊断与清洗流程、Clash 改配置、浏览器只读调研与不抢前台等要点清单"
---

# Linux 桌面维护与操作规范（本机）

## 适用场景
在用户这台 Linux 桌面（niri + xwayland-satellite）上做灯光、打印、网络配置、浏览器自动化、GUI 启动等维护操作时，先按本清单对齐用户偏好，避免返工或破坏其环境。

## 灯光 / RGB
- 统一用 openrgb 走软件通道关灯，并写进 `~/.config/autostart/rgb-off.desktop` 开机自启；接受“开机到登录前回到固件默认灯效”的局限。
- 内存条用 `-m off`；主板（ASUS PRIME X570-PRO）设 Direct + `#000000`（含 RGB/ARGB Header）；显卡 zone 需单独 `-z 1` 写黑，主板级命令打不到该 zone。
- 电源、鼠标充电座、耳机充电座灯由硬件自控，软件关不掉；USB hub 为 Ganged power switching，宁可保持充电也不整口断电，必要时物理遮挡。
- 键盘/鼠标不在 OpenRGB 支持范围，改走厂商网页驱动（M HUB，support.mchose.store）设灯并存板载；显示器灯圈只能走 OSD。

## 打印机维护
- 报错先看面板灯闪次数/官方错误码判故障类型（如黄灯闪 3 次=卡纸 1300），不要先归因缺墨。
- 黑字发绿/发浅先判 PGBK 单黑未出墨被彩墨合成，用四色实心块页面（每块约 6cm）反推是单罐缺墨还是彩墨也弱。
- 动作按顺序做并逐项报实测结果：重墨（深度清洗）→ 清洗打印头 → 喷嘴检查 → 测试页；能软件 `lp` 下发的不要只教用户按面板键，面板独有的项（如墨水系统冲洗）再手按。
- 一次打齐全套测试页（喷嘴检查 + 8 张）由用户本人看纸判断；不确定时先打前几页小样。
- 验收以纸面实际结果为准，不以队列/扫描仪状态代替；量化可把喷嘴检查图放扫描仪左上角、300 dpi 回读缺失行数。
- 排障用同一文件重复打印做差异对比；黑墨缺时接受彩墨合成深色（须选彩色非灰度），但首选补 GI-71 PGBK 或送打印店。

## 网络与配置
- Clash Verge + mihomo：规则层配置改 prepend 文件，改前必须留 `.bak-*` 备份，改后热载进运行中的 mihomo，不要重启整机。
- 下载类流量（Steam 国内 CDN 域：steamserver.net、clngaa.com、eccdnx.com、steamcontent、streamstatic、akamaihd）设 DIRECT，其余流量继续走代理。
- 访问境外站点用 ego 浏览器那套方案，不要用 Google Chrome。
- 大文件传输/打包放后台并轮询进度（rsync 优于 tar+SCP 超时），单文件可接受 20-30 分钟、2-3 MB/s。

## 浏览器与前台交互
- 后台自动化不得干扰前台：不切 niri 焦点、不出可见标签、不注入真实键鼠；浏览器数据须与日常 Helium 实时共用，不接受克隆独立 profile；操作优先在浏览器内模拟点击，不用桌面级真实输入。
- 浏览器技术调研坚持只读：只查官方源码/协议文档，不调用 createTarget/evaluate/Input 等变更命令，不读用户数据库或密钥；结论给一手 URL 与行号、最小可验证路线与否决条件。
- 接入或登录受阻时先自行想办法，不要一上来要用户提供会话或授权。

## 桌面与启动
- 从 DSH 启动 GUI 走 `niri msg action spawn --`，以继承 niri environment；坚持 niri + xwayland-satellite，不退回 Hyprland，也不用 gamescope。
- `pkill -f "<工程>.uproject"` 会匹配自身命令行导致自杀，需规避自匹配；不要杀其他会话的 UnrealEditor 实例。
- 接手会话 run_code 报 `worker-exit: UNKNOWN: unknown error, write` 时：先 `pkill -f` 目标工程、`df -h /tmp /home`、`df -i`，空间不满则 `sudo systemctl restart dsh-web.service`。
- UE 桌面验证遇全屏画面黑，先退全屏窗口化重跑，不当工程 bug 排查；关心 UE 走 Wayland 的动机是彻底去掉 X11/XWayland 残留（愿改源码）。
- 本机 shell 为 Nushell，复杂远端命令写成脚本文件而非内联引号拼接；SSH 凭据在 `~/.ssh/*.sh` 登录脚本中。
- 记忆维护：单条尽量 ≤1000 token，超长按行为维度拆分而非删事实。

## 检查清单
- [ ] 是否属于无法软件下发、需要用户手动的项？先做完所有软件可做的动作再提。
- [ ] 改配置前是否已备份？改动是否热载而非重启？
- [ ] 是否有任何操作会抢前台焦点、弹窗或写用户数据？
- [ ] 打印结论是否基于纸面/扫描回读证据，而非队列状态？
- [ ] 是否避免了对其他正在运行的实例/会话造成干扰？
