# 接入一条新的 SSE 接口

拿到第三方样本后，先确定谁保存会话、谁真正执行每个工具、哪一帧代表执行结束。以脱敏的完整交互编写测试，保留事件边界、字段类型、调用 ID 对应关系和错误帧。只要能把请求和回复翻译成下表的事件，就能复用其余实现。

## 原生会话的推荐方式

有可恢复原生会话时先读[双向透明接入](direct.md)。`delivery: "direct"` 只提交本轮用户消息和已关联的工具结果，要求返回稳定的 `session` 事件。`api.userText(input)` 严格提取一条纯文本，结构化接口用 `input.messages`。`workspace: "session"` 允许把本机目录作为 `input.workspace` 交给可信 Agent。其他路由仍按现有 `history` 工作。

`io.frames(plan, onOpen)` 在 SSE 响应头通过检查后才调用 `onOpen`，适合先订阅再投递。提交只需检查状态时用 `io.send(plan)`，需要返回内容时用 `io.json(plan)`。`cancel` 仅在确知已无本轮可中止任务时可返回 `null`。服务已经停止时发 `cancelled`，宿主终止当前轮并保留排队的消息。原生历史验证用 `readSession(id, io)`，平时聊天不会调用。见 [SDK 类型](../lib/sdk.d.ts)。

## 各层职责

| 文件 | 负责的事情 |
| --- | --- |
| `index.js`、`preset.js`、`lib/host.js`、`lib/adapter.js` | 适配宿主选择和工具接口，管理模型、会话和活跃流 |
| `lib/catalog.js` | 发现外挂，注册和绑定协议、组合装饰器，创建单轮协议实例 |
| `lib/input.js` | 从 DSH 历史恢复远端标识，投影消息、附件和本轮可用工具 |
| `lib/transport.js`、`lib/sse.js` | 发送 HTTP、处理字节分片、事件边界、控制请求、取消及明确声明的续接 |
| `lib/sdk.js`、`lib/mapping.js`、各协议模块 | 每次请求创建独立协议对象，翻译请求与事件。类型入口为 [sdk.d.ts](../lib/sdk.d.ts) |
| `lib/run.js`、`lib/interactions.js` | 汇总工具、原生分块、审批问答、用量和会话回放状态 |

DSH 把一个会话分成多轮，一轮又可能需要多次模型调用。远端的一个 HTTP 流可以跨越多个 DSH 步骤。展示工具和下一步模型请求轮流从同一个流读取。远端调用 ID 与本地展示 ID 分离，只有所属 Agent、展示工具名和本地调用 ID 全部匹配，插件才提供远端结果。

## 外挂开发

核心对外暴露第 1 版注册接口。一个适配器目录可以同时放多个供应商的文件。只有第一层的 `*.agent.json` 和 `*.agent.mjs` 作为入口。其他辅助脚本由入口按相对路径导入，因此可以把一个完整适配器连同自身依赖放在单独的目录。

### 一个文件接入新服务

下面的文件保存为 `review.agent.json`，将地址替换成服务的真实入口。服务使用 POST 接受 `{"query":"…"}`，通过 SSE 的 `event: token` 推送原始文本，以 `event: end` 结束。结束事件也需要至少一行 `data:`。

```json
{
  "apiVersion": 1,
  "agents": [{
    "id": "review",
    "url": "https://agent.example.org/run",
    "protocol": "mapped",
    "mapping": {
      "request": { "body": { "query": { "$": "prompt" } } },
      "raw": true,
      "events": {
        "token": { "type": "text", "text": { "$": "data" } },
        "end": { "type": "done" }
      }
    }
  }]
}
```

### 复用协议与能力

JavaScript 入口导出 `apiVersion = 1` 和 `register(api)`。注册函数可异步执行。宿主提供内置协议、SSE 解析器和 JSON 映射函数，不需要从插件安装目录导入源码。以下文件可以单独保存为 `acme.agent.mjs`。

```js
export const apiVersion = 1;

export function register(api) {
  api.protocol('acme.v1', route => {
    const base = api.builtins['agent-v1'](route);
    return {
      ...base,
      request(input) {
        const plan = base.request(input);
        return { ...plan, body: { ...plan.body, project: route.project } };
      },
    };
  }, route => {
    if (typeof route.project !== 'string') throw new Error('缺少 project');
  });

  api.decorate('acme.review', codec => ({
    ...codec,
    extensions: {
      ...codec.extensions,
      async 'acme.reviewed'(event, ctx) {
        await ctx.reply(event.id, { received: true });
        return [{ type: 'card', kind: 'review', title: '审阅结果', data: event.summary }];
      },
    },
  }));

  api.agent({
    id: 'acme-main', name: '审阅助手', project: 'main',
    url: 'https://agent.example.org/run', replyUrl: '/reply',
    protocol: 'acme.v1', use: ['acme.review'],
  });
}
```

| 接口 | 行为 |
| --- | --- |
| `api.protocol(name, factory, validate?)` | 定义协议。加载时对每条引用它的路由执行可选的校验，发起请求时才调用工厂 |
| `api.decorate(name, wrap)` | 定义可复用的装饰器。每轮按 `use` 从左到右传入上一步的协议对象和路由，返回完整的新协议对象 |
| `api.extend(id, names)` | 将装饰器追加给已声明或稍后声明的 Agent，保留原文件和原有顺序 |
| `api.agent(entry)` | 添加模型。字段与主配置中的单条 Agent 相同，可带私有配置 |
| `api.builtins`、`api.project`、`api.parseSSE` | 复用内置协议工厂、JSON 字段映射和底层解析器 |
| `ctx.reply(id, data)` | 扩展事件回传，使用标准控制信息以及 `type: "extension.result"`、`name`、`id`、`data`。需要 `replyUrl` 或协议的 `reply()` |
| `{ type: 'card', kind, title, data }` | 使用原生工具卡展示任意分类的远端结果。卡片不具有执行权限 |

### 给已有 Agent 追加能力

假设旧配置已有 ID 为 `research` 的 Agent。新增 `sources.agent.mjs` 即可为它解释私有来源事件。移除该文件并重启即可恢复原配置。

```js
export const apiVersion = 1;

export function register(api) {
  api.decorate('vendor.sources', codec => ({
    ...codec,
    extensions: {
      ...codec.extensions,
      'vendor.sources': data => [{ type: 'citation', title: '资料来源', data }],
    },
  }));
  api.extend('research', ['vendor.sources']);
}
```

若装饰器由其他文件提供，也可单独增加一个 `*.agent.json`，内容为 `{"apiVersion":1,"extend":{"research":["vendor.sources"]}}`。同一个装饰器只挂一次。原 Agent 的 `use` 排在最前，其余按目录和文件名顺序追加。添加能力不会直接改变端点、凭据或本机工具授权。

先载入主配置中的 Agent，再按目录顺序和文件名顺序注册外挂。引用在全部注册结束后解析，声明文件可排在协议文件之前。既有 `module` 仍可包裹指定协议，然后再应用 `use`。每个宿主实例使用独立的注册表。Agent ID、协议名、装饰器名分别要求唯一，不允许替换内置协议。版本错误、缺少引用或重名会中止加载并报错。请为第三方名称添加自己的前缀。

工厂和装饰器每次调用都可以创建新的闭包。会话标识、游标和工具状态应保存在闭包或检查点里。模块顶层是共享的，不能存放单轮状态。切换租户、改变检查点格式或更换同名协议的服务语义时，请更新该路由的 `scope`。路由标识包含有序的 `use`，改变装饰器组合后旧检查点不再复用。

### 自定义订阅流程

服务需要分阶段订阅、专用分帧处理或自定义恢复逻辑时，协议工厂可直接返回 `stream(input, io)` 异步生成器。它负责发出标准事件和明确的 `done`，同时可以使用 `reply`、`cancel`、`extensions`、`checkpoint` 和 `restore`。该模式由生成器自己管理续接，框架不会另外调用 `request/decode/end/resume`。

```js
api.protocol('acme.job', () => ({
  async *stream(input, io) {
    const job = await io.json({ body: { messages: input.messages, requestId: input.runId } });
    io.started();
    for (const channel of job.channels) {
      for await (const frame of io.frames({ method: 'GET', url: channel })) {
        if (frame.event === 'token') yield { type: 'text', text: frame.data };
        if (frame.event === 'failed') throw new Error('远端任务失败');
        if (frame.event === 'complete') { yield { type: 'done' }; return; }
      }
    }
  },
}));
```

`io.json` 和 `io.frames` 统一处理同源检查、凭据、取消和 HTTP 状态。发 JSON 时填写 `body`，纯文本、表单、二进制等使用 `rawBody`，二者只能选一个。服务已接受任务而第一次订阅尚未建连时调用 `io.started()`，使中止路径能够发送取消请求。使用其他库时把 `io.signal` 传给它，在生成器的 `finally` 中释放资源。外挂自己发出的网络请求由外挂管理，核心的同源约束只适用于内置请求接口。

完整类型从 `dsh-sse-agent/sdk` 导入，见 [sdk.d.ts](../lib/sdk.d.ts)。可通过 `await loadCatalog({ adapterDirs: [绝对路径] })` 加载一组测试外挂，再用 `await createCodec(catalog.get(id))` 创建新的协议对象。现成的 [JSON 示例](../examples/adapters/simple.agent.json) 和 [JavaScript 示例](../examples/adapters/demo.agent.mjs) 可配合包内的 [本机服务](../examples/server.mjs) 运行。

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
