# SSE Agent for DeepSeek Harness

将一个或多个 HTTP 事件流服务接到 DSH 的原生对话、模式菜单、模型选择器和工具流程。插件运行在 DSH 宿主进程中，使用 Node 内置的 fetch，无需常驻代理。第三方只需提供可描述的请求、事件和结束语义。SSE 规定的是传输格式，具体事件含义由各服务决定。

## 安装并试用

在 DSH 的「插件 → 添加插件」选择本目录或 `npm pack` 生成的安装包。插件适用于 DSH `^0.3.0-rc.4 || ^0.4.0-alpha.1`。Desktop 和 Web 使用各自的插件配置。

1. 在本目录启动示例服务，运行 `node examples/server.mjs`。它只监听 `127.0.0.1:7461`，提供回显和异步任务两种示例。
2. 将启动 DSH 的进程环境变量 `DSH_SSE_CONFIG` 设为 [examples/agents.json](examples/agents.json) 的绝对路径。重新启动对应宿主使变量生效。示例配置定义了 JSON 字段映射。
3. 新建会话，从模式菜单选择 **SSE Agent**，确认模型为「示例 · 字段映射」。输入一段文字，回显服务会把回复拆成两段发回。选择其他模式时也可以在模型菜单中选择某个 SSE Agent。
4. 试用结束后停止示例服务。接入自己的服务时复制配置，修改协议和地址。已有会话保留已选择的模型，新的 SSE Agent 会话默认使用配置的第一项。

已安装插件的 Web 环境可以在另一个 PowerShell 窗口中从本目录启动。

```powershell
$env:DSH_SSE_CONFIG = (Resolve-Path .\examples\agents.json).Path
dsh.cmd web --no-open
```

## 选择接入方式

| 已知的接口特征 | `protocol` | 支持范围 |
| --- | --- | --- |
| 能约定服务端格式 | `agent-v1` | 本插件定义的事件协议，支持远端会话、工具、双向交互、取消和扩展 |
| 请求和响应只是键名或嵌套不同 | `mapped` | [JSON 模板](examples/agents.json) 从事件名称、原始字符串或 JSON 字段生成零到多个事件 |
| AG-UI 事件流 | `ag-ui` | 线程、运行、文本、推理、工具参数分片、远端结果、活动、状态和自定义事件 |
| A2A 0.3 JSON-RPC | `a2a` | `message/stream`、上下文、消息、任务状态和产物，发送最新用户输入，任务由远端执行 |
| Chat Completions 或 Responses | `openai-chat` / `openai-responses` | 多轮消息、工具、图片、推理摘要和用量，需指定 `model` |
| Anthropic Messages | `anthropic` | 文本、公开思考流、客户端和服务端工具、图片和缓存用量，需指定 `model` |
| 需创建任务、再 GET 订阅、动态路径或私有事件 | `module` 配置项 | [独立 JavaScript 模块](examples/jobs.mjs) 可以包裹已有协议，也可以完整实现一个新协议 |

这些选项对应各协议的已实现子集。使用某个 Agent 的名称无法确定其网关使用哪种协议。接入前请比对实际请求、正常回复、失败回复和工具往返样本。[协议和扩展开发说明](docs/protocol.md) 列出了约定、限制和接入步骤。

## 配置

按优先顺序读取 Cordis 插件配置的 `agents`、环境变量 `DSH_SSE_CONFIG` 指向的 JSON 文件、单服务环境变量 `DSH_SSE_URL`。单服务还可使用 `DSH_SSE_PROTOCOL`、`DSH_SSE_MODEL`、`DSH_SSE_TOKEN`，默认协议为 `agent-v1`。没有配置时模型列表为空。读配置失败会报错。更换配置或模块后重启 DSH。

```json
{
  "agents": [
    {
      "id": "research",
      "name": "研究助手",
      "url": "https://agent.example.org/v1/run",
      "protocol": "agent-v1",
      "history": "delta",
      "tokenEnv": "RESEARCH_AGENT_TOKEN",
      "replyUrl": "/v1/reply",
      "cancelUrl": "/v1/cancel",
      "allowTools": ["ask_user_question"],
      "images": true,
      "contextWindow": 128000,
      "efforts": ["low", "high"]
    },
    {
      "id": "review",
      "name": "代码审阅",
      "url": "https://api.example.org/v1/messages",
      "protocol": "anthropic",
      "model": "replace-with-model-id",
      "headerEnv": { "x-api-key": "REVIEW_AGENT_KEY" }
    }
  ]
}
```

- `id` 是稳定的 DSH 模型标识。`model` 是第三方模型名。不同端点、模型、模块、`scope` 或 DSH 会话不会共用保存的远端标识。切换账号或租户时也请更换 `scope` 或 `id`。
- `url` 是完整请求地址。`tokenEnv` 指定 Bearer 令牌的环境变量名，`headerEnv` 为任意认证头映射变量名。凭据只在请求时读取。请使用可信 HTTPS 服务，避免把秘密写入地址、配置、模块日志或会话。
- `history` 默认为 `full`，发送可见的对话历史和工具记录。远端已保存上下文时选 `delta`，收到远端会话标识后只发送新增内容。DSH 的系统提示、开发者消息和额外上下文默认不发送，`includeContext: true` 会扩大共享范围。用户粘贴的文本、文件路径和已有工具结果仍可能含敏感信息。
- `images: true` 开启图片输入，按接口转换为 Base64。文件按 DSH 的文件引用文本传输。模型上下文容量和推理强度只填服务端实际支持的值。
- `allowTools` 默认为空。只有名单与 DSH 当前实际提供的工具重合时才会把定义交给远端。需要更多本机工具时，在具有这些工具的模式下选择 SSE 模型。工具仍受 DSH 的权限和沙箱策略约束。
- `replyUrl` 和 `cancelUrl` 由配置指定，默认不发送控制请求。`timeoutMs` 是可选的整轮时限，包含等待用户的时间。`maxEventBytes` 默认为 2 MiB。`unknown` 可设为 `record`、`card` 或 `error`，默认把未知扩展放进 DSH 会话回放数据。
- `module` 必须指向本机可信的 ESM 文件绝对路径。它在宿主中运行，拥有与其他 DSH 插件相同的权限。仅改字段时优先使用 `mapped`。
- 自动标题、压缩等辅助请求不会提交给 Agent。若启用这些功能，请在 DSH 另选辅助模型，以免将辅助请求作为新任务执行。

## 开发与验证

```powershell
npm test
npm run test:host
node --expose-internals test/host.mjs C:\path\to\node_modules\@deepseek-ai\dsh\lib\bin.js
npm pack
```

`npm test` 使用协议样本和本机 HTTP 示例。后两条宿主测试命令二选一。第一条使用 Windows Desktop 随附的 CLI，第二条使用指定 CLI 和当前 Node，版本须满足该 CLI 的要求。测试把本地入口放进临时 Web 配置，依次验证预设、远端工具和计划卡、本机工具续轮及保持 SSE 连接的实时回传。测试不会安装到日用配置。
