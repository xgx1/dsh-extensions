---
name: linux-desktop-rgb-off
description: "在 Linux 下用 OpenRGB 与厂商驱动关闭机箱/外设 RGB 灯并做登录自动持久化，含硬件无法软件关闭项的规避策略"
---

# Linux 桌面 RGB 灯效关闭与持久化

## 适用场景
在 Linux 桌面（niri/Hyprland 等 Wayland 环境）下，希望在不影响系统正常使用、不停服务、不重启整机的前提下，用软件/命令通道关闭尽可能多的机箱与外设 RGB 灯光，并让设置在登录后自动生效。

## 步骤
1. 盘点设备：内存条、主板、显卡、电源、显示器、键盘、鼠标及无线充电座（MagDock/耳机座）、USB hub。
2. 用 `openrgb` 枚举并逐设备处理，不要指望一条全局命令覆盖所有 zone：
   - 内存条（如 ENE DRAM）：`-d <idx> -m off`。
   - 主板（如 ASUS PRIME X570-PRO）：设为 Direct 模式 + `#000000`，覆盖板载 LED 与 RGB Header 1/2、ARGB Header 1。
   - 显卡（如 Sapphire 7900 XT，ARGB 线接主板 Addressable RGB Header 1）：主板级颜色命令打不到该 zone，需单独 `-z <zone> -c 000000` 写黑。
3. 不在 OpenRGB 支持范围的键盘/鼠标（如 MCHOSE Jet75-II、A7 V2 Ultra+）：改用厂商网页驱动（如 support.mchose.store 的 M HUB）关灯并存到板载配置。
4. 只能走硬件通道的：显示器灯圈用 OSD 菜单关闭；电源白光、充电座灯为硬件自控；GB 口无法单端口断电的 USB hub 宁可保留充电也不整口断电，必要时物理遮挡。
5. 持久化：写 `~/.config/autostart/rgb-off.desktop`，登录后执行一条链式命令，例如：
   `/usr/bin/openrgb --noautoconnect -d 0 -m off -d 1 -m off -d 2 -m direct -c 000000 -d 2 -z 1 -c 000000`
6. 明确并接受局限：开机到登录前灯效会回到固件默认；桌面环境治理优先用 openrgb / niri msg / systemd 用户单元等软件通道，尽量不停服务、不重启整机。

## 检查清单
- [ ] 每个可控 zone 都已单独设 off 或写黑（尤其显卡独立 zone）
- [ ] 外设用厂商驱动关灯且已保存板载配置
- [ ] 确认哪些灯是硬件自控/需 OSD，用遮挡或说明作为兜底
- [ ] USB hub 未因整口断电而失去充电功能
- [ ] autostart 的 .desktop 存在且命令可复现登录后效果
- [ ] 已向用户说明开机到登录前的灯效回退属预期行为
