# 验证一个新接入的 Agent

## 从仓库地址自动接入

收到接入请求的 Agent 先读 [CONNECT.md](https://github.com/MindCastlePlayground/dsh-sse-agent/blob/main/CONNECT.md)。以下命令在完整解压的发布套件中运行。macOS 和 Linux 将 `.\Start.cmd` 换成 `sh Start.command`。

```powershell
.\Start.cmd --inspect --json
.\Start.cmd --connect --agent my-agent --adapters "D:\MyAgent\dsh-adapters" --live --json
```

- `--inspect` 只识别 DSH、插件版本、配置位置与外挂目录，校验包内安装文件。`action` 可能是首次安装 `install`、升级 `upgrade`、启用 `enable` 或复用 `reuse`。
- `--connect` 接受一个只含待安装外挂与依赖的目录。目标必须允许合成消息。默认发送 7 个核心场景，包含首条 `hello`，再用真实 DSH 运行时和安装好的插件，在独立 Web 配置下发送 4 条消息。`--with`、`--profile` 和各项时间限制可按下文指定。
- 用 `--target desktop` 或 `--target web` 指定宿主。自定义位置可传 `--desktop-exe` 和应用可执行文件的绝对路径，或 `--dsh-cli` 和 npm 安装的 `@deepseek-ai/dsh/lib/bin.js`。Web 也可通过 `--target web --desktop-exe 路径` 使用 Desktop 随附的 CLI 和包管理器。
- `--json` 输出单个结果。只有退出码为 0 且 `ok: true` 才通过。`stage` 指示当前阶段，`checks` 记录接口场景和耗时，`host` 记录隔离宿主的实际对话。`activation: "saved"` 表示目标配置已保存，`hostMode: "isolated-web"` 说明验证使用的宿主。运行中窗口须另外确认已加载新路由。
- 核心测试不通过时不安装。相同文件可复用，内容冲突报 `DEPLOY_CONFLICT`。部署后若发现 ID 重复、插件安装失败或宿主测试失败，只回收本轮新增且未被改写的外挂文件。已由 DSH 安装的共享插件会保留。根据 `installedVersion`、`enabled` 和实际错误核对当前状态。若有用户配置覆盖或禁用了插件入口，先查 `PROFILE_OVERRIDE`。
- 外挂和插件包分别保存在实际外挂目录和 `$DSH_HOME/sse-agent/packages`。后者供 DSH 的包管理器再次安装时读取。清理解压目录不影响这两处文件。

## 从 Agent 自己的记录验证双向透明

支持原生历史的外挂在 `--connect --live` 或单独的 `--live --suite core` / `full` 后加 `--verify-direct`。需要 `delivery: "direct"` 和只读的 `readSession` 实现。测试前会检查这两项，缺失时不发送模型请求。使用独立的、允许测试的原生服务和工作区。

1. 在会话 A 记住随机口令，在 B 使用另一个口令，回到 A 续问。两次 A 的原生标识必须相同，B 必须不同。
2. 从原生服务读取这两条新会话，逐条核对角色、用户原文、助手可见正文和顺序。多出的前缀、历史重送、漏字、空格或换行变化都会导致失败。结果只记录状态，不输出原文和原生标识。
3. `--connect` 会对安装后的隔离 DSH 再做相同核对。只有两组都通过才返回 `directVerified: true`。验证只增加读请求。已声明共享目录的接口测试会使用临时空目录。

`DIRECT_ROUTE`、`DIRECT_READER` 表示路由或读回能力缺失。`DIRECT_ID`、`DIRECT_RESUME`、`DIRECT_ISOLATION` 分别指缺失原生标识、续聊换会话或不同会话共用标识。`DIRECT_EVIDENCE` 表示缺少可比较的正文，`DIRECT_READ` 表示读回失败，`DIRECT_HISTORY` 表示历史不符。隔离宿主的读回错误会标记 `hostStage: "direct"`。

此项覆盖两组文本会话。工具、工作区访问、审批、取消以及 Desktop 窗口的实际操作需分别验证。参考 [OpenCode 实测方法](direct.md)。

## 单项测试

在解压后的 `dsh-sse-connect` 文件夹中直接调用启动器。Windows 示例使用 PowerShell，macOS / Linux 将 `.\Start.cmd` 替换为 `sh Start.command`。Windows x64 离线版提供完整运行时。轻量版可使用 DSH Desktop 自带运行时，或现成的 Node.js 22+。

```powershell
.\Start.cmd --demo
.\Start.cmd --agent my-agent --adapters ..\adapters --live --suite core
```

不传参数时启动器会自检并提供复制安装包路径和接入指令的菜单。`--example` 单独启动本机回显服务。以下开发示例中的 `node checks/agent.mjs` 是插件源码入口，参数与启动器一致，可直接替换为对应平台的启动器。验证真实 DSH 宿主时还需满足该版宿主的运行要求。

## 选择验证范围

| 命令选项 | 实际验证 | 请求范围 |
| --- | --- | --- |
| `--demo` | 自带服务和临时外挂，默认 17 个场景，另查加载及取消送达 | 仅本机回环示例 |
| `--agent ID` | 发现外挂，验证配置、绑定协议、创建实例 | 不发业务请求 |
| `--agent ID --replay success.sse --expect "正文片段"` | 用样本代替一次 SSE 响应，核对解析、正文和结束事件 | 不访问目标服务，不需要传输层凭据 |
| `--agent ID --live` | 通过目标外挂执行真实请求，默认 `core` | 使用目标服务，可能产生费用 |
| 追加 `--dsh-cli /path/to/@deepseek-ai/dsh/lib/bin.js` | 启动真实 DSH Web 进程，创建会话、选择预设和模型、发消息、检查完成事件和回复 | `smoke` 追加 1 轮，`core` 或 `full` 追加 4 轮 |

`--adapters` 指定测试目录，可重复使用。`--config` 指向含 `agents` 或 `adapterDirs` 的配置文件。两者同时提供时命令行目录优先，配置中的 Agent 仍加载。显式指定任一项时不会混入默认目录或环境中的其他路由。两者都省略时沿用插件的环境变量和默认发现规则。`--agent` 使用路由的 `id`，单服务环境变量模式为 `default`。只用可信的插件和配置。加载与回放时会阻止普通 `fetch` 联网，JavaScript 外挂本身拥有本机代码执行权限，不能用这个机制隔离未知代码。

`--replay` 接受包含空行分帧的原始 UTF-8 SSE 正文，不含 HTTP 响应头。先脱敏，保留事件名和字段类型。异步任务创建、续订或控制回传需要多次请求，请用本地服务或获准的 `--live`。回放成功只代表这份样本可用。请勿把凭据、私有内容放在 `--expect` 或命令行。用包中的 [回显样本](../examples/simple.sse) 可直接验证字段映射。从发布包运行时，将下方路径中的 `./examples` 换成 `./scripts/runtime/examples`。

```sh
node checks/agent.mjs --agent simple --adapters ./examples/adapters --replay ./examples/simple.sse --expect "收到：你好"
```

## 对自己的服务运行

以下示例假设外挂在 `./adapters`，ID 为 `my-agent`。先做加载和单轮检查，再做核心场景。生产服务可能存在自动操作，请在允许发送合成消息且不会执行实际业务动作的测试环境使用 `--live`。

```sh
node checks/agent.mjs --agent my-agent --adapters ./adapters
node checks/agent.mjs --agent my-agent --adapters ./adapters --live --suite smoke
node checks/agent.mjs --agent my-agent --adapters ./adapters --live --suite core --with usage,remote --json
node checks/agent.mjs --agent my-agent --adapters ./adapters --live --suite core --dsh-cli /path/to/@deepseek-ai/dsh/lib/bin.js
```

`smoke` 仅运行 `hello`。`core` 包含下列 7 项。所有场景通过正式适配器执行，测试器提供会话存储和模拟的用户交互服务。每次运行重新生成随机口令。

| 场景 | 通过条件 |
| --- | --- |
| `hello` | 收到含预期内容的正文，文本增量与最终文本一致，正常结束 |
| `remember` | 在会话 A 写入随机口令，得到正确回复 |
| `isolate` | 在 B 写入另一口令，回复中不混入 A 口令，已返回的远端会话 ID 不复用 |
| `recall` | 回到 A，无提示口令时仍能给出原口令 |
| `stream` | 收到至少两段正文增量，首段和段间耗时达标 |
| `cancel` | 在首段正文处中止，适配器报告取消，不产生后续正文或正常终止 |
| `recover` | 用刚中止的同一个会话再次发消息，正常收到新的口令 |

`--first-ms 15000` 和 `--gap-ms 15000` 分别限制首段正文耗时和两段正文间的最长间隔。`--timeout-ms 60000` 限制每个场景总耗时。三个值均可改为正整数毫秒数。计时从发起本轮适配器调用开始。推理和心跳不算正文。多个增量可能被代理缓冲后集中送达，计时反映客户端收到数据的节奏。取消通过表示客户端停止，只有 `--demo` 还会核对服务端收到取消控制请求。要证明真实后台任务停止，需核对目标服务的任务状态。

`--dsh-cli` 在临时 `DSH_HOME` 中加载插件和目标协议，使用新的随机口令复查 `hello` 或前四项。它禁用本机工具、交互回传和自动标题，检查 DSH 记录的提供方、模型 ID 和回复，不修改日常会话。该检查不覆盖 Desktop 界面。

## 按需增加能力

`--with` 在所选套组后增加指定场景，例如 `--suite smoke --with usage,image`。`--suite full` 一次要求全部 7 项核心场景与以下 7 项扩展。未实现的能力会导致失败，按实际声明选用。演示的 `full` 还会注入远端错误、提前断流、未授权本机工具三类异常，只有收到对应失败才算通过。

| 场景 | 前提和检查 |
| --- | --- |
| `usage` | 收到协议用量事件，输入和输出为非负整数 |
| `remote` | 服务端提供无副作用的回显工具，远端工具卡含本轮口令，随后有正常正文 |
| `tool` | `tool.call` 后发起下一次请求，正确带上测试工具结果 |
| `live` | `tool.request` 和回传接口在同一流内完成往返 |
| `question` | 提出一次带选项的问题，测试器选中第一项，服务端复述对应口令 |
| `permission` | 测试器拒绝一次真实审批，核对 `denied` 回复，或确认服务明确发出 `cancelled` 并停止本轮 |
| `image` | 路由开启 `images`，请求体中能找到原始 1×1 PNG 字节或其 Base64，且收到预期回复。此项不判断视觉理解，重编码或改走图片 URL 的协议需另验 |

`tool` 和 `live` 需要测试路由的 `allowTools` 包含 `sse_check_echo`。测试器只提供这一个工具，接收 `{"value":"本轮口令"}`，生成提示词中没有的一次性回执，检查最终回复是否包含回执。不会执行目标指定的其他本机工具。远端自身能做什么取决于其部署权限。

## 为专用 Agent 调整提示

权限用例须选用能真正触发审批的安全操作。仅用自然语言询问权限，或者工具自己返回失败，都不能通过。若拒绝后按目标协议直接中止，报告包含 `permissionOutcome: "cancelled"` 和 `approvalMs`。没有正文时用到达审批的耗时代替首段耗时做检查。连接关闭、超时、普通执行错误不会算作拒绝成功。显式设置 `cases.permission.expect` 时必须收到所要求的正文。不要为通过测试伪造一段 `denied` 回复。

用 `--profile 文件.json` 替换对应场景的 `prompt` 或 `expect`。预期按正文子串匹配。`{{token}}` 代表本次随机口令。记忆和隔离场景必须保留随机口令校验，`recall` 提示中禁止出现口令。工具和提问的提示也需保留口令。`cancel`、`tool`、`live` 有固定判据，仅可改提示。不要在提示中放置真实账号或业务数据。

```json
{
  "apiVersion": 1,
  "cases": {
    "hello": { "prompt": "查询公开样例文档的标题", "expect": "使用指南" },
    "stream": { "prompt": "先写 {{token}}，再逐条概括样例文档的五个章节。" }
  }
}
```

## 读取结果

`--json` 在标准输出写一个 JSON 对象，`mode` 表示验证层级，`results` 记录每项的 `id`、`ok`、耗时和失败码，`skipped` 列出未执行项。退出码 `0` 表示所选检查全部通过，`1` 表示检查失败，`2` 表示命令行、入口路径或测试配置无效。失败时停止后续请求。日志隐藏原始回复、提示、地址和异常正文。

| 失败码 | 优先排查 |
| --- | --- |
| `CATALOG`、`NOT_FOUND` | 外挂后缀、目录、`apiVersion`、路由 ID 和协议注册 |
| `CREDENTIAL`、`HTTP_…`、`CONNECT`、`CONTENT_TYPE` | 进程可见的凭据变量、访问权限、请求地址、SSE 响应头 |
| `OFFLINE_NETWORK`、`REPLAY_REQUEST` | 在注册时发起网络请求，或用单响应回放测试多步协议 |
| `ANSWER`、`ISOLATION`、`REPLAY_STATE` | 提示与预期、历史传递、会话标识、检查点 |
| `EOF`、`PROTOCOL`、`REMOTE_ERROR` | 对照脱敏原始帧定位映射、错误和完成标记 |
| `NOT_STREAMING`、`FIRST_SLOW`、`GAP_SLOW`、`TIMEOUT` | 代理缓冲、服务响应、正文拆分和耗时限制 |
| `ECHO_NOT_ALLOWED`、`TOOL`、`TOOL_RESULT`、`CARD` | 回显工具权限、参数、调用 ID、回传路径、远端结果 |
| `TOOL_AFTER_DENIAL` | 拒绝后仍报告远端工具成功。核对授权回传和工具执行顺序，使用单一安全操作重试 |
| `HOST`、`HOST_…` | DSH CLI 路径、Node 版本、会话创建、模型选择或宿主回复 |
