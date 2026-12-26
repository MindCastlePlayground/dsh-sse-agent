# 接入一条新的 SSE 接口

拿到第三方样本后，先确定谁保存会话、谁真正执行每个工具、哪一帧代表执行结束。以脱敏的完整交互编写测试，保留事件边界、字段类型、调用 ID 对应关系和错误帧。只要能把请求和回复翻译成下表的事件，就能复用其余实现。

## 各层职责

| 文件 | 负责的事情 |
| --- | --- |
| `index.js`、`preset.js`、`lib/adapter.js` | 向 DSH 注册模型、预设和展示工具，管理活跃流和生命周期 |
| `lib/input.js` | 从 DSH 历史恢复远端标识，投影消息、附件和本轮可用工具 |
| `lib/transport.js`、`lib/sse.js` | 发送 HTTP、处理字节分片、事件边界、控制请求、取消及明确声明的续接 |
| `lib/sdk.js`、`lib/mapping.js`、各协议模块 | 每次请求创建独立协议对象，翻译请求与事件。类型入口为 [sdk.d.ts](../lib/sdk.d.ts) |
| `lib/run.js`、`lib/interactions.js` | 汇总工具、原生分块、审批问答、用量和会话回放状态 |

DSH 把一个会话分成多轮，一轮又可能需要多次模型调用。远端的一个 HTTP 流可以跨越多个 DSH 步骤。展示工具和下一步模型请求轮流从同一个流读取。远端调用 ID 与本地展示 ID 分离，只有所属 Agent、展示工具名和本地调用 ID 全部匹配，插件才提供远端结果。

## 推荐协议 agent-v1

这是一种可供新服务采用的约定。客户端向配置地址 POST JSON，携带 `Accept: text/event-stream`。以下为首轮示例。可选字段见 `AgentInput`。`sessionId` 指 DSH 会话，`runId` 是本次请求标识，`remoteSessionId` 来自先前成功回复的 `session` 事件。

```json
{
  "version": 1,
  "sessionId": "local-1",
  "runId": "run-1",
  "messages": [
    { "id": "u1", "role": "user", "content": [{ "type": "text", "text": "比较两条路线" }] }
  ],
  "tools": []
}
```

服务返回 `Content-Type: text/event-stream`。每个事件以空行结束。类型可以放在 JSON 的 `type` 中，也可放在 SSE 的 `event:` 行中。两者同时出现时应一致。以下远端工具只展示一次。

```text
id: 1
data: {"type":"session","id":"remote-1"}

id: 2
data: {"type":"tool.start","id":"r1","name":"检索路线","input":{"query":"步行"}}

id: 3
data: {"type":"tool.result","id":"r1","output":["山脊线 8 公里","溪谷线 5 公里"]}

id: 4
event: text
data: {"text":"溪谷线短 3 公里。"}

id: 5
data: {"type":"usage","usage":{"inputTokens":37,"outputTokens":12}}

id: 6
data: {"type":"done","reason":"stop"}

```

### 事件及效果

| 事件 | 主要字段 | DSH 行为 |
| --- | --- | --- |
| `session` | `id` | 在已完成的助手消息中保存远端会话标识 |
| `text`、`reasoning` | `text` | 增量正文或服务公开的推理摘要，同类连续分片合成块 |
| `tool.start`、`tool.delta`、`tool.result` | `id`、`name`、`input`、`text`、`output`、`isError` | 远端执行。可交错返回多项结果，`output` 优先于累积的文本。仅发送结果时须附名称 |
| `tool.call` | `id`、`name`、`arguments` | 请求 DSH 本机执行，随后服务必须发送 `done`。执行结果进入下一次模型请求，可并行发出多个调用 |
| `tool.request` | 同上 | 请求 DSH 本机执行并保持当前流，等 `tool.result` 回传后继续。一次等待一个结果，不能嵌套在尚未结束的远端工具里 |
| `permission` | `id`、`reason` | 调 DSH 原生审批，仅本次明确允许才传回 `approved: true`，缺少审批服务时拒绝 |
| `question` | `id`、`questions` | 调原生问答，支持选项、多选与自由回答。受当前宿主是否提供问答及子代理权限限制 |
| `progress`、`plan`、`task`、`subagent`、`handoff`、`command` | `title`、`data` | 在原生工具卡里展示远端进展或协作信息。不会创建本地子会话、任务或执行命令 |
| `artifact`、`citation`、`diff`、`terminal` | `title`、`data` | 工具卡展示结构化产物、来源、差异和终端输出。不会自动下载、修改文件或打开终端 |
| `usage` | `usage` | 采用最后一份累计值。`inputTokens` 为未缓存输入，缓存读写分列，`reasoningTokens` 属于输出的一部分 |
| `state`、`extension`、其他自定义名 | `data` 或完整事件 | 先交给扩展处理器，再按 `unknown` 记录、显示或报错。不自动执行状态补丁 |
| `done` 或 `[DONE]` | 可选 `reason` 为 `stop` 或 `max-tokens` | 完成本轮。无内容、还有工具未完成、截断的本机调用都会报错 |
| `error`、`cancelled` | 无需发送内部异常 | 明确失败。本地中止会打断读取并按配置通知远端 |
| `heartbeat` 或冒号注释 | 无 | 不产生会话内容 |

### 双向交互

SSE 只负责从服务端向 DSH 推送。需要用户或本机工具回复时，服务端保持流开启，插件发独立的同源 POST。控制请求携带 `sessionId`、`runId` 及可用的 `remoteSessionId`、`lastEventId`。服务成功接收后返回 2xx。服务端根据 `id` 匹配对应请求。

```json
{"type":"question","id":"q1","questions":[{"id":"route","question":"选哪条路线？","options":[{"label":"山脊线"},{"label":"溪谷线"}]}]}
```

| 服务请求 | 发送到 `replyUrl` 的字段 |
| --- | --- |
| `question` | `{"type":"question.result","id":"q1","answers":[{"id":"route","selected":["溪谷线"]}]}` |
| `permission` | `{"type":"permission.result","id":"p1","approved":false}` |
| `tool.request` | `{"type":"tool.result","id":"call1","isError":false,"content":[{"type":"text","text":"…"}]}` |

实时工具回传支持文本结果。`tool.call` 适合常见的模型工具循环，`tool.request` 适合等待回调再继续的任务服务。需要执行本地技能、MCP 或委派工具时，用 DSH 已经向该会话开放的工具和参数，逐项配置 `allowTools`。远端只能请求已经下发的工具。

## 仅用配置进行映射

[可直接运行的示例](../examples/agents.json) 把用户文本放到 `query`，读取 `data.kind`，再把 `data.payload.value` 转成正文。映射保留数字、数组和对象类型。

- `mapping.request` 生成 `{method?, url?, headers?, body?}`。缺省使用配置地址和 POST。输入可引用 `AgentInput` 字段、`latest` 和最新用户文本 `prompt`。
- `{"$":"a.b.0"}` 读取必需字段，`{"$?":"a.b"}` 读取可选字段。只读自有属性，不求值代码。字符串常量原样保留。
- `eventKey` 默认 `frame.event`，也可设为 `data.type` 等。`raw: true` 让 `data` 保持字符串。`doneData` 在解析 JSON 之前匹配终止标记。
- `events` 每个键可对应单个事件、顺序事件数组或空数组。将供应商错误帧明确映射为 `error`。例如没有事件名、整帧为原始文本的服务可使用以下配置。

```json
{
  "request": { "body": { "input": { "$": "prompt" } } },
  "raw": true,
  "doneData": "[DONE]",
  "events": { "message": { "type": "text", "text": { "$": "data" } } }
}
```

## 自定义模块

模块导出 `createCodec(route, base)`。若选择了内置协议，`base(route)` 返回其新实例。处理不同厂商的私有字段时，在模块里组合原协议和扩展处理器。厂商名或事件名不会触发自动探测。

```js
export function createCodec(route, base) {
  return {
    ...base(route),
    extensions: {
      'vendor.plan'(data) {
        return [{ type: 'plan', title: '执行计划', data: data.steps }];
      },
      'vendor.billing'(data) {
        return [{ type: 'extension', name: 'billing', data: data.cost }];
      },
    },
  };
}
```

| 方法 | 用途 |
| --- | --- |
| `request(input, api)` | 返回请求描述。可以先 `await api.json(plan)` 创建任务，取得任务 ID 后调用 `api.started()`，再返回 GET 订阅描述 |
| `decode(frame, api)` | 按到达顺序返回事件数组，可在本实例的闭包里组装分片。`frame` 包含 `event`、`data`、可选的 `id` 与 `retry` |
| `end(api)` | 仅流读到 EOF 时调用。协议有确切成功证据时才返回 `done` |
| `extensions[name]`、`extensions['*']` | 将私有事件翻译为零到多个事件，第二个参数含名称、请求和中止信号。输出不会递归调用扩展 |
| `reply(body)`、`cancel(body)` | 为回传和停止生成专用请求描述，覆盖静态地址 |
| `resume(control, api)` | 仅当接口保证事件 ID 稳定且严格从游标后恢复时实现。中断后至多一次 GET，自动附加 `Last-Event-ID`，不重发任务 POST |
| `checkpoint()`、`restore(value)` | 完成时同步返回可持久化的 JSON，重新进入同一会话和路由时恢复。不要存凭据、临时授权链接或私有思考内容 |

[异步任务示例](../examples/jobs.mjs) 实现了创建、订阅、续接、私有来源事件、检查点和取消。执行 `node examples/server.mjs` 后，把下面的 `module` 改为该示例的本机绝对路径即可测试。示例服务会主动结束第一次订阅，第二次 GET 从事件 1 后继续。下一轮从 DSH 回放信息恢复计数。

```json
{
  "agents": [{
    "id": "jobs",
    "url": "http://127.0.0.1:7461/jobs",
    "protocol": "agent-v1",
    "module": "C:/path/to/dsh-sse-agent/examples/jobs.mjs"
  }]
}
```

## 协议边界

- [AG-UI 事件](https://docs.ag-ui.com/concepts/events) 中，参数结束与工具结果分开处理。已出现远端结果的工具只展示，无结果且在本轮开放的客户端工具等 `RUN_FINISHED` 后才交 DSH。生成参数放入 `forwardedProps`，需要对端理解。`STATE_DELTA` 不自动修改本地状态。
- [A2A 0.3](https://a2a-protocol.org/v0.3.0/specification/) 只实现 JSON-RPC 消息流，接收任务、状态、产物和直接回复。需要输入或认证的中断会报错。不同版本、鉴权交互和任务重订阅应新增对应模块。
- [OpenAI 流式接口](https://developers.openai.com/api/docs/guides/streaming-responses) 的工具参数在完整后才交给 DSH。Chat 处理单候选和交错工具，Responses 暂不支持 `stop`。托管工具等私有事件可通过扩展处理器展示。
- [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) 缺省输出上限为 4096。设置推理强度要求模型支持 adaptive thinking。当前不实现 `pause_turn` 续写、签名思考块回放或开发者角色。
- 网络出错、格式不符、未收到完成依据时不会把部分输出当成成功。暂停在卡片步骤的连接只存在于当前进程中，进程重启不会自动重发未完成任务。后续明确的新用户消息可发起新请求。恢复已有任务取决于服务是否支持相应游标与幂等语义。
