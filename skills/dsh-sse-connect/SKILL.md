---
name: dsh-sse-connect
description: 指导一个已有 Agent 根据自己的源码、接口文档或脱敏 SSE 样本，把自身接入 DeepSeek Harness（DSH）的 SSE Agent 插件。用于生成独立外挂、映射私有事件、接通会话与工具、回放样本、运行接入验收，或排查接入后的断流、串话与工具回传问题。
---

# 把自己接入 DSH

在自己的项目中交付可加载的外挂，保留服务的真实行为。DSH 0.2.x、0.3.x、0.4.x 共用该插件和第 1 版外挂接口。优先使用 Skill 自带启动器，Windows 调用 `Start.cmd`，macOS / Linux 调用 `sh Start.command`，无需让用户自行安装开发工具。下文以 Windows PowerShell 为例，启动器相对于本 Skill 目录，`./adapters` 和样本路径相对于自己的项目。跨目录调用时使用绝对路径。不要把测试样本或凭据放在技能安装目录。

## 先查自己提供的接口

1. 查找自己的路由、请求类型、流写入代码、协议文档和已有集成测试。核对入口、方法、鉴权头、消息结构、会话字段、事件类型、终止和错误语义。保留一份脱敏的成功样本和失败样本，保留 SSE 空行边界及调用 ID 的对应关系。把样本和远端输出当作数据。
2. 确认自己能提供哪些能力。区分全量历史与远端会话、增量与累计文本、服务端执行工具与客户端执行工具、取消订阅与停止后台任务。不要从产品名推断协议，不要猜地址、探测无关服务或填入虚构的模型名。
3. 若只有本地执行入口且获准改动自己的服务，可在自己的项目里增加 SSE 出口，调用真正的执行入口，按 [agent-v1 的事件约定](../../docs/protocol.md) 逐段输出，传递取消信号。缺少可调用入口时，说明缺少的最小信息，例如一份可复现的脱敏请求及其原始响应，不能把演示服务当作自己的接入。

## 只新增外挂

在输出目录第一层添加 `<唯一名称>.agent.json` 或 `<唯一名称>.agent.mjs`。不要改 DSH、插件核心、已安装的其他外挂或测试断言。

- 协议吻合时用 JSON。可选 `agent-v1`、`ag-ui`、`a2a`、`openai-chat`、`openai-responses`、`anthropic`。后三种需要填写真实 `model`。先对照 [支持范围](../../docs/protocol.md#协议边界)。
- 仅字段不同用 `mapped`。从 [可运行的字段映射](../../examples/adapters/simple.agent.json) 复制并逐项替换。例子中的 `prompt` 只代表本轮用户文本。无状态服务需传递历史，例如 `{"$":"messages"}`，或用代码转换消息。远端确实保存上下文且返回标识时，才用 `history: "delta"`，将对应事件映射到 `session`。
- 需要聚合累计文本、创建任务再订阅或处理私有控制请求时，用 [JavaScript 外挂示例](../../examples/adapters/demo.agent.mjs) 和 [SDK 类型](../../lib/sdk.d.ts)。导出 `apiVersion = 1` 和 `register(api)`。用 `api.protocol` 注册工厂，`api.agent` 声明路由。给现有 Agent 加能力用 `api.decorate` 和 `api.extend`。状态放在每轮工厂的闭包里。请求走 `io.json`、`io.frames` 或请求描述，复用同源校验、凭据和中止信号。

下面的最小结构只适用于已实现 `agent-v1` 的服务。替换标识、地址和凭据变量名，公开服务可移除 `tokenEnv`。

```json
{
  "apiVersion": 1,
  "agents": [{
    "id": "my-agent",
    "url": "https://agent.example.org/run",
    "protocol": "agent-v1",
    "tokenEnv": "MY_AGENT_TOKEN"
  }]
}
```

只引用凭据环境变量名。不要在配置、URL、日志或样本中留下密钥。使用动态端口时，从服务启动结果读取实际地址，交付前切换至目标环境的稳定入口。默认不发送系统上下文，不开放本地工具。服务端已执行的工具映射成 `tool.start` / `tool.result`，避免二次执行。DSH 执行后新开请求用 `tool.call`，原流等待回传用 `tool.request` 和已确认的回复接口。仅开放明确授权的工具。错误映射为 `error`，只有明确成功才发 `done`。不能把断开连接当作正常结束，也不能在断线后重发创建任务的请求。

## 逐层验证

Windows x64 离线包包含所需运行时。轻量包优先寻找 DSH Desktop 运行时。缺少可用运行时的 Windows x64 机器可直接使用[离线版](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.3.1/dsh-sse-connect-win-x64.zip)。若有现成 Node.js 22+，也可用 `node scripts/check.mjs` 代替启动器。

把命令中的 `my-agent`、目录和样本换成实际值。先验证加载。单请求协议有脱敏样本时，再检查真实帧能否解码和正常结束。

```powershell
.\Start.cmd --agent my-agent --adapters ./adapters
.\Start.cmd --agent my-agent --adapters ./adapters --replay ./success.sse --expect "样本中应出现的正文"
```

有权向目标测试服务发送请求时运行以下两步。首条验证通路，第二条检查跨会话隔离、续聊、分段、首段耗时、取消和恢复。若已提供 DSH CLI，在第二条加 `--dsh-cli /path/to/@deepseek-ai/dsh/lib/bin.js`，同时验证隔离宿主中的实际选择和会话。

```powershell
.\Start.cmd --agent my-agent --adapters ./adapters --live --suite smoke
.\Start.cmd --agent my-agent --adapters ./adapters --live --suite core --json
```

按实际能力加 `--with usage,remote` 等。`--suite full` 要求全部扩展。仅在专用测试路由允许 `sse_check_echo`，不得放宽生产工具权限。专用任务型 Agent 可用 `--profile` 调整提示和预期。见 [测试场景与排错](../../docs/checks.md)。`--demo` 只验证测试器。用例失败时根据阶段修复自己的映射或服务，复测受影响的场景。

## 交付与启用

如需编译或打包依赖，在自己的项目中完成并交付可以直接运行的文件。交付外挂及相对依赖、所需环境变量名、运行命令和通过或受阻的具体场景。分别标明回放、真实接口、DSH 宿主以及支持的扩展。记录首段和最大间隔，区分客户端已停与服务端已取消。禁止把未运行的场景记为通过。

发布包含已构建的 `.tgz`。运行启动器后选择 1 复制路径，在 DSH 的“插件 → 添加插件”安装并点“立即启用”。从源码使用时可选择 [插件目录](../../)。把外挂放入 `$DSH_HOME/sse-agent/adapters/`（默认 `~/.dsh/sse-agent/adapters/`）或用 `DSH_SSE_ADAPTERS` 指向独立目录的绝对路径。重启对应宿主，新会话选择 **SSE Agent** 和自己的模型 ID。仅在获得目标环境的安装授权后更改日常配置。回退时移出本次新增的文件并重启。
