# 双向透明接入

用户在 DSH 里发一条消息，目标 Agent 应在自己的原生会话里收到同一条消息，沿用它平时的工具、登录、模型、权限和工作区规则。DSH 通过已有的模型选择器、消息分块、工具卡、提问和审批来展示、控制这一轮。每个能力都要能说清由谁执行、如何确认结果。

## 接口怎么选

| 目标 Agent 实际提供的能力 | 接入方式 |
| --- | --- |
| 能创建、继续原生会话，返回稳定标识 | 优先 `delivery: "direct"`，由 Agent 保存历史 |
| 需要先订阅共享 SSE，再投递消息 | JS 外挂用 `io.frames(plan, onOpen)`。收到真实响应头后再提交，按会话和本次消息 ID 过滤事件 |
| 只有可恢复会话的 CLI 或 SDK | 外挂或自有桥接调用正式入口。把目录、会话和权限当作独立参数，流式传入用户内容，保留原有配置 |
| 只能接收完整历史 | 继续用 `history: "full"` 和结构化角色。报告无原生会话，勿声称已验证原生续聊 |
| 只有底层模型接口 | 只能证明模型可用。要保留 Agent 的行为，还需找到它的执行入口 |

## 发给 Agent 的内容

- 声明 `delivery: "direct"` 后，核心只交付最近一次助手消息之后的真实用户输入，以及与本次会话内已授权本地工具调用 ID 匹配的结果。不会把系统提示、目标提醒、子代理通知、摘要、展示卡、旧轮次或其他模型的回复拼进新问题。此模式要求 `history: "delta"`，不兼容 `includeContext: true`。
- 纯文本接口用 `api.userText(input)`，声明式映射用 `{"$":"prompt"}`。保留空格、换行和相邻分块的原文。多条输入、图片或工具结果必须使用 `input.messages` 对应的原生结构，无法表示时明确报错。不要额外写“你正在 DSH 中”、重写身份、添加角色标签或把问答结果作为新一轮用户消息。
- 第一次调用创建原生会话并发出 `{ type: 'session', id }`。后续使用 `input.remoteSessionId`，同一路由续聊时不允许暗中更换标识。切换客户端可以继续同一原生会话，DSH 只展示本端收到的内容，不会自动导入其他客户端的消息。路由、端点、模型、账号范围或本地会话变化后，重新建立映射。不同租户或账号使用不同的 `scope`，不要把凭据放进去。
- 默认不分享工作目录。只有用户允许目标 Agent 访问同一台主机的该目录时才设 `workspace: "session"`，从 `input.workspace` 读取当前会话的绝对路径，作为 Agent 原生工作区参数传递。映射找不到时停止，避免在插件安装目录或用户主目录误操作。
- 控制权跟随执行方。DSH 的沙箱和工具名单约束 DSH 本地执行；目标服务自己运行的程序、文件访问和联网遵循目标自己的权限。传入目录不会建立沙箱。若要求逐次审批，先在目标 Agent 配好询问策略，确认它会发出权限请求。接入器不自动改写、放宽或持久化权限。

## 让 DSH 识别真实能力

| 原生行为 | 外挂应做的事 |
| --- | --- |
| 模型、上下文和输出上限 | 填实际的 `name`、`description`、`contextWindow`、`defaultMaxTokens`。仅当服务接受选择并实际生效时声明 `efforts`、`defaultEffort`、`images` |
| 流式输出 | 逐段发 `text`。只展示服务公开且允许转交的推理摘要。有用量时发 `usage`，跟踪标识可随 `done` 的 `requestId`、`traceId` 返回 |
| 远端执行工具 | 映射为 `tool.start`、`tool.delta`、`tool.result`，保留真实顺序和错误状态。标题可读，结果只含允许展示的内容。DSH 只展示一次，不重复执行 |
| DSH 执行工具 | 按需声明 `allowTools`，取与当前宿主实际可用工具的交集。续轮调用用 `tool.call`，原流等待用 `tool.request`。只把结果交给匹配的调用 |
| 需要用户决定 | `question` 保留问题 ID、详情、选项和多选。按需要提供 `intent`。`permission` 交给 DSH 审批，仅明确允许一次可发回同等授权。拒绝、跳过和中止按目标语义回传 |
| 终止与重试 | 正常完成发 `done`，服务失败发 `error`，已被中止发 `cancelled`。取消要停止当前请求或撤回排队项。别把断流当成功，别重发创建请求，别中止他人的任务 |

状态化服务可实现 `readSession(id, io)`，用 `io.json({ url, headers })` 对本次新建的原生测试会话执行同源 GET，按原顺序返回 `{role: "user" | "assistant", text: string}[]`。完整处理分页，把同一回复的可见正文按实际顺序合并。用服务端真实记录，禁止用请求缓存重建。验证器将角色、内容、顺序、会话延续及隔离与两端观测值逐一比较。详见[接入测试](checks.md)。

## 参考实现 · OpenCode 2.x

[这个独立文件](../examples/opencode/opencode.agent.mjs)使用本机 OpenCode 的 `/api/session`、`/api/event`、原生收件队列和交互接口，在 OpenCode 2.4.2 上验证。无需额外代理服务。只有确认当前安装提供这些接口时才使用。不要把此文件用于旧版 API 或其他 Agent。

1. 在 DSH 所在的用户环境完成 OpenCode 自身登录和配置，运行 `opencode service start`。默认读取该用户的 `$XDG_STATE_HOME/opencode/service.json` 或 `~/.local/state/opencode/service.json`，也可以用 `OPENCODE_SERVICE_STATE` 指定可信文件。只连接本机回环地址，服务口令不会写入外挂。
2. 默认使用 OpenCode 的设置。需要固定目标时，可在接入器和实际 DSH 进程的环境中设置 `DSH_OPENCODE_MODEL=provider/model` 和 `DSH_OPENCODE_AGENT`。获准共享本机目录时设置 `DSH_OPENCODE_WORKSPACE=session`。临时终端设置不会自动出现在已经启动的 Desktop 中。
3. 在已解压的套件目录运行以下命令。会发送真实测试消息并安装到选定宿主。macOS 或 Linux 使用 `sh Start.command` 替换 `.\Start.cmd`。

```powershell
.\Start.cmd --inspect --json
.\Start.cmd --connect --agent opencode-v2 --adapters ./scripts/runtime/examples/opencode --live --verify-direct --with usage --json
```

4. 在新会话中选择 **SSE Agent → OpenCode**。在授权测试目录放一份内容随机的文件，要求它读取，再问一次只依赖上文的问题。还可用 OpenCode 自己的客户端接着这条原生会话说话，回到 DSH 查问刚刚提供的新信息。分别核对双方记录。不要在两个客户端同时抢答同一条交互。

示例支持单条纯文本、原生续聊、远端工具、简单字符串或多选表单、一次审批、用量和停止。未声明图片、复杂条件表单、推理强度或 DSH 代执行工具。服务地址变化时需重载插件并新建会话。若目标只能返回部分能力，向用户说明可用项和限制。
