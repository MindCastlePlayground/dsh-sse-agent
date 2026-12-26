# dsh-sse-agent

这是一个 DeepSeek Harness 宿主插件。加载时会打印 `[dsh-sse-agent] 已加载`。
在 `index.js` 的 `apply(ctx)` 中注册功能，配置入口在 `cordis.patch.yml`。

在插件仓根目录检查语法、打包，并用单独的开发配置检查加载层。

```powershell
npm test
npm pack
dsh plugin --profile dsh-sse-agent-dev add (Get-Location).Path
dsh --profile dsh-sse-agent-dev --dump-config
dsh plugin --profile dsh-sse-agent-dev remove dsh-sse-agent
```

新增运行时文件时，同步更新 `package.json` 的 `files`。版本和发布记录由本仓维护。
