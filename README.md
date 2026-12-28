# SSE Agent for DeepSeek Harness

将第三方 Agent 接入 DSH 原生会话、模式菜单、模型选择器和工具流程。兼容 DSH 0.2.x、0.3.x、0.4.x。每个 Agent 通过独立文件描述接口，新增适配无需修改插件核心。

## 发给目标 Agent 的一句话

复制以下整句，发给能在 DSH 所在机器上运行命令、读写文件的目标 Agent。

```text
请按 https://github.com/MindCastlePlayground/dsh-sse-agent 的 CONNECT.md 把你自己接入我本机的 DSH，自动下载安装并启用插件、适配你的真实接口、完成测试，最后告诉我在哪里选你。
```

**接到请求的 Agent 请从 [CONNECT.md](https://github.com/MindCastlePlayground/dsh-sse-agent/blob/main/CONNECT.md) 开始执行。** 下载已打包的套件，确认目标宿主，按自己的接口新增独立外挂。接入命令会验证真实接口、安装并启用插件、部署外挂，最后在隔离的 DSH 会话里检查模型和回复。无需用户下载、构建或手动复制路径。

目标 Agent 需要可调用的执行入口及相应权限。若它不能在本机运行命令，可将同一请求和接口资料交给有本机权限的编程助手。首次打开 DSH Desktop 时，按欢迎页提示完成登录。已有会话或正在运行的宿主可能需要重载。不要把密钥发进聊天。

## 优先保留两端的原生行为

有原生会话的 Agent 推荐使用 [双向透明接入](docs/direct.md)。DSH 继续负责显示消息、工具步骤、提问与审批。目标 Agent 使用自己的身份、历史、模型和工具，只收到本轮用户原文及匹配的结构化结果。它自己执行的操作仍受它的权限策略约束。

支持读取原生历史时，接入命令加 `--verify-direct`，同时核对新建会话、续聊、隔离、消息顺序和原文。可参考 [OpenCode 2.x 独立外挂](examples/opencode/opencode.agent.mjs)，它直接连接本机服务，无需再启一个桥接进程。普通用户仍只需发送上面一句话。

## 手动安装或离线使用

**下载一个 ZIP，完整解压即可。** 插件、接入 Skill、示例和测试器已打包，无需编译、安装 npm 依赖或 Python。

| 下载 | 适用环境 |
| --- | --- |
| [轻量版](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect.zip) | 已安装 DSH Desktop 或具备 Node.js 22+ 的机器。支持 Windows、macOS 和 Linux 启动脚本 |
| [Windows x64 离线版](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect-win-x64.zip) | Windows x64，无需在系统安装 Node.js。内含官方运行时，适合换机或交给另一台设备上的 Agent |
| [仅下载 DSH 插件](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-agent-0.5.1.tgz) | 已有外挂，只需安装或更新插件 |

1. 打开解压后的 `dsh-sse-connect` 目录。Windows 双击 **Start.cmd**，macOS 双击 **Start.command**，Linux 运行 `sh Start.command`。启动器自动执行本机自检。
2. 输入 **1** 并回车，复制插件路径。在 DSH 的 **插件 → 添加插件** 中粘贴，安装后点 **立即启用**。
3. 回到启动器，输入 **2** 并回车，将复制的接入指令交给能读取该目录的目标 Agent。它会按自己的实际接口制作和验证外挂。跨机器使用时应在目标机器解压后生成指令。
4. 确认外挂已放到 DSH 的 `sse-agent/adapters` 目录，启动目标服务，重启 DSH。新建会话选择 **SSE Agent** 和目标模型。

[从零接入图文指南](docs/first-run.md) · [本机回显示例](docs/first-run.md#local-example) · [接入测试](docs/checks.md) · [协议与外挂开发](docs/protocol.md)

## 从源码目录试用

在 DSH 的「插件 → 添加插件」选择本目录或 `npm pack` 生成的安装包。DSH 0.2.x、0.3.x 和 0.4.x 共用一个包，包含预发布版。Desktop 和 Web 分别启用插件，可共享同一套外挂。

1. 在本目录启动示例服务，运行 `node examples/server.mjs`。它只监听 `127.0.0.1:7461`，提供回显和异步任务两种示例。
2. 将启动 DSH 的进程环境变量 `DSH_SSE_CONFIG` 设为 [examples/agents.json](examples/agents.json) 的绝对路径。重新启动对应宿主使变量生效。示例配置定义了 JSON 字段映射。
3. 新建会话，从模式菜单选择 **SSE Agent**，在右下角的模型菜单选择「示例 · 字段映射」。输入一段文字，回显服务会把回复拆成两段发回。选择其他模式时也可以在模型菜单中选择某个 SSE Agent。
4. 试用结束后停止示例服务。接入自己的服务时复制配置，修改协议和地址。已有会话保留已选择的模型，新会话显示「请选择模型」时请手动选择目标 Agent。

已安装插件的 Web 环境可以在另一个 PowerShell 窗口中从本目录启动。

```powershell
$env:DSH_SSE_CONFIG = (Resolve-Path .\examples\agents.json).Path
dsh.cmd web --no-open
```

## 只增加文件，接入新 Agent

默认外挂目录是 `$DSH_HOME/sse-agent/adapters/`，未设置 `DSH_HOME` 时为 `~/.dsh/sse-agent/adapters/`。把文件放进这个目录后重启 DSH。插件先注册所有协议和装饰器，再解析 Agent 的引用。可以把一组 Agent、协议和扩展做成一个文件，也可以拆开复用。移除时移出对应文件并重启。

| 新增文件 | 适合的场景 | 可复制的示例 |
| --- | --- | --- |
| `*.agent.json` | 已有协议或只需转换请求、事件的字段 | [回显服务](examples/adapters/simple.agent.json) |
| `*.agent.mjs` | 新协议、私有事件、多次订阅、专用校验或控制请求 | [任务服务与来源卡片](examples/adapters/demo.agent.mjs) |

要在独立目录试用两种外挂，先运行 `node examples/server.mjs`，在本目录另开一个 PowerShell 窗口运行以下命令。需要在对应的 Web 配置中启用本插件。

```powershell
$env:DSH_SSE_ADAPTERS = (Resolve-Path .\examples\adapters).Path
dsh.cmd web --no-open
```

新会话选择「SSE Agent」，模型列表会出现「示例 · 异步任务」和「示例 · 字段映射」。测试时请避免同时加载同名示例。使用 `DSH_SSE_ADAPTERS` 指定多个**绝对路径**时，Windows 用 `;`，其他系统用 `:` 分隔。也可在顶层配置 `adapterDirs` 数组。优先级为配置数组、环境变量、默认目录，`adapterDirs: []` 关闭自动发现。

已有 Agent 可以用单独的外挂文件[追加能力](docs/protocol.md#给已有-agent-追加能力)，原配置保持不变。只读取指定目录第一层符合后缀的常规文件。JavaScript 外挂拥有本地插件权限，使用可信文件和目录。JSON 外挂不能指定可执行的 `module`，可以引用已经注册的协议。详见[外挂开发与版本约定](docs/protocol.md#外挂开发)。

## 单独运行接入测试

将 [dsh-sse-connect](skills/dsh-sse-connect/SKILL.md) 交给能读自己项目的 Agent。发布包中直接运行启动器。需要重复执行测试时，在 Windows 使用 `.\Start.cmd --demo`，在 macOS / Linux 使用 `sh Start.command --demo`。

下面的命令从插件目录运行。第一条检查套组本身，第二条只加载目标外挂。第三条向实际服务发送测试消息，请使用获准的测试环境。

```sh
node checks/agent.mjs --demo
node checks/agent.mjs --agent my-agent --adapters ./adapters
node checks/agent.mjs --agent my-agent --adapters ./adapters --live --suite core
```

更换测试提示、回放脱敏样本、指定扩展能力或用真实 DSH CLI 验证会话，见 [接入测试说明](docs/checks.md)。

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
- `delivery: "direct"` 专用于有原生会话的 Agent，默认采用增量模式，禁止混入系统上下文或完整历史。只在授权共享本机目录时增加 `workspace: "session"`。
- `images: true` 开启图片输入，按接口转换为 Base64。文件按 DSH 的文件引用文本传输。模型上下文容量和推理强度只填服务端实际支持的值。
- `allowTools` 默认为空。只有名单与 DSH 当前实际提供的工具重合时才会把定义交给远端。需要更多本机工具时，在具有这些工具的模式下选择 SSE 模型。工具仍受 DSH 的权限和沙箱策略约束。
- `replyUrl` 和 `cancelUrl` 由配置指定，默认不发送控制请求。`timeoutMs` 是可选的整轮时限，包含等待用户的时间。`maxEventBytes` 默认为 2 MiB。`unknown` 可设为 `record`、`card` 或 `error`，默认把未知扩展放进 DSH 会话回放数据。
- `module` 必须指向本机可信的 ESM 文件绝对路径。它在宿主中运行，拥有与其他 DSH 插件相同的权限。仅改字段时优先使用 `mapped`。
- 自动标题、压缩等辅助请求不会提交给 Agent。若启用这些功能，请在 DSH 另选辅助模型，以免将辅助请求作为新任务执行。

## 开发与验证

以下步骤只供维护者构建和发布。发布新版本时，将根目录 `CONNECT.md` 中的版本和两份 ZIP 的 SHA-256 更新为打包器的输出，再从公开链接校验。`npm run pack:skill` 用 Python 3 生成轻量包，`npm run pack:win` 同时制作 Windows x64 离线包。后者会从 [Node.js 官方发行目录](https://nodejs.org/dist/v24.24.0/) 读取预构建压缩包，核对固定 SHA-256，只随包分发 `node.exe` 和原始 `LICENSE`。缓存放在 `.local/node-release/`，运行启动器时不会下载依赖。

```powershell
npm test
npm run test:host
node --expose-internals test/host.mjs C:\path\to\node_modules\@deepseek-ai\dsh\lib\bin.js
npm run test:baselines
$package = npm pack --silent
npm run test:baselines -- $package
```

`npm test` 使用协议样本和本机 HTTP 示例。`test:host` 使用 Windows Desktop 随附的 CLI，也可以直接指定 CLI 和符合版本要求的 Node。每次测试都会新建临时 Web 配置，把插件包按真实名称放入该配置，依次验证预设、远端工具卡、本机工具续轮、实时回传和切换外挂。测试结束后移除临时配置。

`test:baselines` 默认从总仓的 `.local/dsh-baselines/` 读取宿主，独立仓可设 `DSH_BASELINES_DIR`。各版本放在 `<版本号>/node_modules/@deepseek-ai/dsh/`，Windows 共用 `runtime/node_modules/node-win-x64/bin/node.exe`。版本目录会自动发现，缺少任一版本线或关键包混装会报错。不带参数使用工作树。传入本地 `npm pack` 生成的 `.tgz` 时，使用 `tar` 临时解包，同一份内容交给所有基线。
