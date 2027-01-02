# dsh-omni-image

Linux 宿主工具，沿用 dsh-skilllens 包布局和 DSH 图片附件协议，无需构建。依赖 `jobs`、`agents`、`tools`、`attachments` 及 `~/.local/bin/omni-h3`。将包以 `link:<插件绝对目录>` 引入目标 profile，加载同名 bundle（或仅在已有 `tools`、`attachments` 的预设内插入 `name: dsh-omni-image`，不要重复挂载）。

默认异步，`inspect(await tools.omni_generate_image({ prompt: '雨后的山谷' }))` 返回 jobId。任务完成后原会话收到文件卡片，DSH 原生通知报告结果；用 `job_output` 取路径、`read_image` 展示，`job_kill` 取消。不跨宿主重启，不排队。

同步调用在 `run_code` 外层设 `timeoutMs: 600000`：

```js
const result = await tools.omni_generate_image({ prompt: '雨后的山谷', wait: true })
inspect(result.path, result.image)
```

插件不另设超时；同步模式下外层超时或取消会终止生成进程组。仅接受 CLI 最后一行给出的 `~/Pictures/Omni-H3/` 内绝对 PNG 路径；附件受宿主大小和格式限制。

测试：在本目录执行 `node --test index.test.js` 或 `bun test index.test.js`，用临时 HOME 下的模拟 CLI。
