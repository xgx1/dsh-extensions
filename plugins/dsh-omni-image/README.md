# dsh-omni-image

Linux 宿主工具，沿用 dsh-skilllens 包布局和 DSH 图片附件协议，无需构建。依赖 `jobs`、`agents`、`tools`、`attachments` 及 `~/.local/bin/omni-h3`。将包以 `link:<插件绝对目录>` 引入目标 profile，加载同名 bundle（或仅在已有 `tools`、`attachments` 的预设内插入 `name: dsh-omni-image`，不要重复挂载）。

默认异步，`inspect(await tools.omni_generate_image({ prompt: '雨后的山谷' }))` 返回 jobId。任务完成后原会话收到文件卡片，DSH 原生通知报告结果；用 `job_output` 取路径、`read_image` 展示，`job_kill` 取消。同一宿主内跨会话按提交顺序逐张生成，同步任务也排队。可取消等待中或执行中的任务；失败不阻塞后续任务。外部视频或 CLI 占用时通过 Linux `flock` 等待生成锁。队列不跨宿主重启。

普通模式 `mode: "normal"`：`ref` 接受单张图片绝对路径或路径数组，供普通编辑。角色一致性不要用此入口。

人物模式 `mode: "consistency"`：`characters` 每人一个 `{name, sheet}`，角色名和文件均不可重复。必须由用户提供横向拼图，左到右为同一角色正面、侧面、背面；缺图停止，不代生成，不用普通照片代替。程序校验文件和横向画幅，内容需核对。按数组顺序自动编号绑定；提示词使用相同角色名。不能混传 `ref`。

尺寸优先级：指定 `width` 和 `height` > 提示词明确竖/横构图 > 首张参考图（拼图按单栏）> 正方形。默认竖 832×1216、横 1216×832、方 1024×1024；自定义边长 256–2048 且为 32 倍数，总像素 ≤1048576。`seed` 为 0–2147483647 整数，默认随机。PNG 旁同名私有 JSON 记录实际提交参数和提示词、参考图摘要，不记录原文或图像。

依赖更新后的 `omni-h3 image`（`--character NAME SHEET` 可重复，`--size W H`，`--seed N`，Python Pillow）。常驻服务需要 `--llm_vision`（`~/.model/Omni-H3/mmproj-Qwen3VL-8B-Instruct-F16.gguf`），缺了参考图会报 `missing reference image slots`。CLI 也可手动用：`omni-h3 image --ref /abs/ref.png -- '描述'`。

同步超时包含排队时间，长队列请用默认异步。同步调用在 `run_code` 外层设 `timeoutMs: 600000`：

```js
const result = await tools.omni_generate_image({ prompt: '雨后的山谷', wait: true })
inspect(result.path, result.image)
```

```js
inspect(await tools.omni_generate_image({
  mode: 'consistency', prompt: '小林在樱花树下读书，竖构图',
  characters: [{ name: '小林', sheet: '/abs/lin-three-view.png' }], seed: 42,
}))
```

插件不另设超时；同步模式下外层超时或取消会终止生成进程组。仅接受 CLI 最后一行给出的 `~/Pictures/Omni-H3/` 内绝对 PNG 路径；附件受宿主大小和格式限制。

测试：在本目录执行 `node --test index.test.js` 或 `bun test index.test.js`，用临时 HOME 下的模拟 CLI。

加载方式：profile `~/.dsh/profiles/web` 以 `link:` 依赖 + `dsh.profile.bundles` 中的 `dsh-omni-image`（bundle patch 插入 `id: dsh-omni-image`）加载，服务端插件在 `dsh web` 启动时读取；改完 `index.js` 需重启 `dsh web` 宿主才能生效（无 HMR），已有会话的工具 schema 也随宿主重启更新。
