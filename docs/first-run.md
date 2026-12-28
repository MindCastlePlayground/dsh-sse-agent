# 从零把一个第三方 Agent 接入 DSH

SSE Agent 0.5.1 支持 DSH 0.2.x、0.3.x、0.4.x。想让目标 Agent 完成接入，把下面这句话直接发给它。

```text
请按 https://github.com/MindCastlePlayground/dsh-sse-agent 的 CONNECT.md 把你自己接入我本机的 DSH，自动下载安装并启用插件、适配你的真实接口、完成测试，最后告诉我在哪里选你。
```

目标 Agent 读取[接入流程](https://github.com/MindCastlePlayground/dsh-sse-agent/blob/main/CONNECT.md)后，负责下载、校验、部署和测试。它需要能在 DSH 主机上执行命令，能调用自己的实际服务，也能在授权范围内发送测试消息。成功后新建会话，选择 **SSE Agent** 和它返回的模型名。查看[实际界面](#6-确认-dsh-真的在调用目标-agent)。

首次打开 Desktop 时，如果出现登录页，按提示完成 DSH 登录后再选模型。目标 Agent 也要有可用的登录状态。两边的账号由各自应用管理。

下面是**手动安装和排障**步骤。插件、Skill、示例和测试器都已打包，无需编译、安装 npm 依赖或 Python。

## 1. 选一个包，解压后启动

| 设备 | 下载 | 启动方式 |
| --- | --- | --- |
| Windows x64，想直接使用或带到另一台电脑 | [Windows x64 离线版](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect-win-x64.zip) | 双击 `Start.cmd` |
| 已安装 [DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/releases) 或已有 Node.js 22+ | [轻量版](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect.zip) | Windows 双击 `Start.cmd`，macOS 打开 `Start.command`，Linux 运行 `sh Start.command` |
| 已有外挂和测试器，只要更新 DSH 插件 | [单独的安装包](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-agent-0.5.1.tgz) | 在 DSH 的插件页安装，详见第 5 节 |

请先**完整解压**，在解压出的 `dsh-sse-connect` 目录运行启动器。不要直接在压缩包中双击，也不要下载 GitHub 自动生成的 Source code 代替发布包。离线版自带 [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/)，只在包内运行，不修改系统 PATH。轻量版会寻找 Desktop 的运行时或已有的 Node.js。轻量版未找到运行时时，Windows x64 可改用离线版，其他平台可通过 `DSH_SSE_NODE` 指向现有 Node.js 22+ 的绝对路径。

**快速接入只需以下操作。**

1. 启动器自动进行 19 项本机自检。看到通过后，输入 `1` 并回车，复制已打包的插件路径。在 DSH 侧栏选择 **插件 → 添加插件**，粘贴路径，安装后点击 **立即启用**。
2. 回到启动器，输入 `2` 并回车，复制带实际 Skill 路径的接入指令，发给目标 Agent 或能读它的项目的编程助手。目标 Agent 负责生成、验证和交付可直接使用的外挂。若剪贴板不可用，直接复制启动器显示的文字。
3. 核对 Agent 已把外挂装到实际 DSH 目录。若它只交付了文件，按第 5 节复制。启动目标服务，完全重启 DSH。新建会话，先选 **SSE Agent** 模式，再选择自己的模型。

自检只访问本机演示服务。实际服务需要它自己的地址和授权。想先看到一条真实的 DSH 回复，可以试用[本机回显示例](#local-example)。Web 部署时，以**运行 DSH 进程的机器**上的路径、服务地址和环境变量为准。若 Agent 在另一台设备运行，在那台设备解压后复制指令，最后将验证好的外挂传回 DSH 主机。

后面各节供手动复核或排障。Windows 命令假设解压目录为 `$HOME\DSH-SSE\dsh-sse-connect`，Agent 交付目录为 `$HOME\DSH-SSE\adapters`，用其他目录时请替换路径。

## 2. 确认目标 Agent 能提供什么

优先使用 Agent 自己的会话接口，参照[双向透明接入](direct.md)核对原文、上下文、工具归属和审批。OpenCode 2.x 的本机服务可以直接复用套件内的独立外挂。工作区只在明确授权时共享，Agent 自己执行的操作仍遵循自己的权限策略。

打开目标 Agent 自己的项目、文档或管理界面，找出**真正执行该 Agent 的调用入口**。如果它提供服务模式，按它自己的说明启动并保持运行，记录完整请求地址、鉴权变量名、协议、会话方式和成功终止事件。桌面窗口能对话，并不能证明它已经开放 HTTP 接口。

| 手上的条件 | 做法 |
| --- | --- |
| 目标 Agent 能读写自己的项目 | 让它读取下节的 Skill，自行生成外挂 |
| 只有公开 API 或脱敏样本 | 将 Skill 和接口文档交给能写文件的编程助手。保留一份成功和失败的原始 SSE 样本，去掉凭据与业务数据 |
| 已知兼容内置协议 | 直接写一份 `*.agent.json`，见 [支持范围和示例](../README.md#选择接入方式) |
| 只有 CLI、SDK、WebSocket 或轮询接口 | 有权调用其后端时，可在目标侧增加一层桥接，调用真实 Agent 并向 DSH 输出 [agent-v1](protocol.md) 事件。自定义流程也可实现 `*.agent.mjs`。不要用底层模型接口冒充含记忆和工具的 Agent |
| 只有封闭界面，没有可调用接口或可改源码 | 先向提供方取得接口、SDK 或可集成的执行入口。现有材料不足以接通原生 SSE |

## 3. 把 Skill 交给目标 Agent

能安装 Skill 的客户端可导入整个 `dsh-sse-connect` 文件夹。能读取本地文件的 Agent 也可以直接打开 `SKILL.md`。若 Agent 在另一台机器，传给它完整 ZIP，要求它返回生成的外挂目录和相对依赖。启动器的第 2 项会自动填入路径。也可以手动发送以下内容。

> 请读取「解压后的 dsh-sse-connect 目录」中的 SKILL.md，根据你的实际源码、接口文档和脱敏样本，把你自己接入 DeepSeek Harness。把独立外挂和所需相对依赖写到「工作目录下的 adapters 目录」，入口文件直接放在这一层。保留你的会话、工具和取消语义，仅通过新增文件实现。不要改 DSH 和插件核心，不要把凭据写入文件。先做离线加载和可用的样本回放。有权调用测试服务时，再运行 smoke、core 和实际支持的扩展测试。交付模型 ID、服务启动方式、凭据变量名、测试结果和未通过项。如果没有可调用入口，请指出缺少的具体接口信息。

正常交付物类似下列目录。入口使用 JSON 或 JavaScript 其中一种即可，不能让两个文件注册相同 ID。

```text
DSH-SSE/
  dsh-sse-connect/
    Start.cmd
    Start.command
    dsh-sse-agent-0.5.1.tgz
    SKILL.md
    scripts/check.mjs
  adapters/
    my-agent.agent.json
```

只有服务确实接受 `agent-v1` 时，才可用以下最小模板。替换 `url` 为完整的真实请求地址。无需鉴权时去掉 `tokenEnv`。其他协议参考 [JSON 字段映射](../examples/adapters/simple.agent.json) 或 [多阶段任务外挂](../examples/adapters/demo.agent.mjs)。

```json
{
  "apiVersion": 1,
  "agents": [{
    "id": "my-agent",
    "name": "我的助手",
    "url": "https://agent.example.org/run",
    "protocol": "agent-v1",
    "tokenEnv": "MY_AGENT_TOKEN"
  }]
}
```

`id` 用于测试命令和会话绑定，`name` 是模型列表中的显示名，`model` 是上游要求的模型标识。插件还支持 `mapped`、`ag-ui`、`a2a`、`openai-chat`、`openai-responses` 和 `anthropic` 等协议子集。仅配置一个地址无法推断所有私有事件。

## 4. 测试待安装的外挂

若目标 Agent 需要凭据，先设置外挂指定的环境变量。`tokenEnv` 指定的变量会被读作 Bearer Token，其他认证头用 `headerEnv`。Windows 可在“编辑账户的环境变量”中新建用户变量。新终端及重新启动的 DSH 进程都要能读到它。用 `Test-Path Env:MY_AGENT_TOKEN` 检查当前终端是否有这个变量，不要打印值。不要把密钥放在聊天窗口、地址、样本、Git 或命令行里。

确认目标服务已就绪。将 `$id` 换成上一步返回的 ID。先检查文件，再对获准的测试环境发请求。`--live` 会消耗目标服务资源，远端 Agent 可能执行其自带操作。下面重新定义路径，以便从新终端继续。

```powershell
$root = Join-Path $HOME 'DSH-SSE'
$kit = Join-Path $root 'dsh-sse-connect'
$check = Join-Path $kit 'Start.cmd'
$stage = Join-Path $root 'adapters'
$pkg = Join-Path $kit 'dsh-sse-agent-0.5.1.tgz'
$id = 'my-agent'
& $check --agent $id --adapters $stage
& $check --agent $id --adapters $stage --live --suite smoke
& $check --agent $id --adapters $stage --live --suite core
```

- 第一条只加载配置与协议。若有脱敏的单次响应，可追加 `--replay 文件.sse --expect "预期正文片段"`。
- `smoke` 发一条消息。`core` 检查单轮回复、记忆、隔离、无提示续聊、流式输出、取消和取消后恢复。它还报告首段正文耗时、最长输出间隔和总耗时。
- 可按已声明能力追加 `--with usage,remote` 等。专用问答或检索服务可用 `--profile` 替换提示。`full` 要求全部扩展能力，不适合作为所有服务的最低门槛。详见[测试说明](checks.md)。
- 单条命令退出码为 `0` 才表示所选检查全部通过。`1` 表示检查失败，`2` 表示参数或测试配置有误。真实后台是否停止还要查询目标服务，不能只凭客户端停流判断。

## 5. 放置外挂并安装插件

只将检查过、可信的文件放入自动发现目录。`*.agent.mjs` 会在 DSH 宿主中运行。默认不共享 DSH 系统上下文，也不开放本机工具。特别是工具测试请使用独立测试路由。

已通过启动器安装插件且已由 Agent 部署外挂时，可直接去第 6 节。手动安装时，将 `adapters` 中的**内容**连同依赖一起复制到默认目录，不要再套一层文件夹。已有同名外挂时，先核对文件，避免覆盖其他配置。

在第 4 节打开的 PowerShell 窗口中运行以下命令。也可以直接用文件管理器复制。

```powershell
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$dest = Join-Path $dshHome 'sse-agent/adapters'
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Get-ChildItem -LiteralPath $stage | Copy-Item -Destination $dest -Recurse
& $check --agent $id --adapters $dest
$pkg
```

`$pkg` 的输出就是下步要粘贴的绝对路径。若已设置 `DSH_SSE_ADAPTERS` 或配置了 `adapterDirs`，请放到实际选中的目录。入口只扫描第一层。默认路径为 Windows 的 `%USERPROFILE%\.dsh\sse-agent\adapters\`，macOS / Linux 的 `~/.dsh/sse-agent/adapters/`。不要把自己的外挂放在插件包的 `node_modules` 内。

1. 打开 DSH。Desktop 按该版欢迎页完成必要的登录或配置。若单独使用 Web，启动 Web 本身要满足 [DSH 的运行要求](https://github.com/deepseek-ai/deepseek-harness/blob/main/README.zh.md#run)。在合适的 Node.js 环境中可运行 `npx @deepseek-ai/dsh@0.4.0-alpha.2 web`。若 Web 安装插件时报缺少 pnpm，请先为宿主准备 pnpm，再重启 Web。若浏览器要求连接主机，打开终端给出的完整启动链接，不要把带登录信息的链接发给他人。
2. 进入工作区。Web 0.4 首次出现“开始使用”时可关闭该弹窗。SSE 主对话使用目标 Agent 自己的凭据。自动标题、压缩等辅助请求需另配支持这些用途的模型。
3. 点击侧栏 **插件 → 添加插件**，在 **包名或地址** 中粘贴 `.tgz` 文件的绝对路径，不加引号。点击 **安装**，按提示确认来源。
4. 在“已安装”弹窗中点 **立即启用**。如果弹窗已关闭，在已安装列表点 **SSE Agent** 并启用。检查 **SSE Agent** 和 **Agent 预设定义** 两项均为“运行中”。Desktop 与 Web 使用不同的插件配置，在哪一端使用就在哪一端安装。
5. 如果插件已在运行后才复制外挂或更改环境变量，完全退出并重新启动对应宿主。Desktop 要从托盘退出。只刷新网页不会重读进程环境变量。

![在插件详情中核对两个组件都在运行](images/web-plugins.png)

## 6. 确认 DSH 真的在调用目标 Agent

选定一个测试工作区，新建会话。点击输入框上方的模式菜单（通常显示“标准模式”），选择 **SSE Agent**。下图为 DSH Web 0.4.0-alpha.2。

![在新会话的模式菜单选择 SSE Agent](images/web-mode.png)

再看输入框右下角。点击 **请选择模型** 会直接打开列表。如果这里显示当前模型名，点击后再选 **模型**。在 **SSE Agent** 组中选择自己的外挂。即使只有一个模型，空白会话也可能需要这一步。已有会话可能保留旧模型。下图的“示例 · 字段映射”是本机示例的名字。

![在模型菜单选择外挂提供的模型](images/web-model.png)

用自己的 Agent 做下面的手动检查。

1. 在会话 A 发送“请记住口令 蓝杉-482，现在只回复这个口令”。
2. 新建会话 B，选择同一 Agent，发送“请记住口令 白桦-719，现在只回复这个口令”。
3. 回到 A 发送“我之前让你记住的口令是什么”。检查回复为 A 的口令。
4. 要求输出二十行短句，观察是否分段显示。点击停止，再发一句新消息。检查新回复能正常结束，并在目标服务的请求记录中确认入口与会话正确。

| 现象 | 处理 |
| --- | --- |
| 看不到模式 | 查当前 Desktop/Web 是否安装并启用。早期 0.2 版可在“设置 → 通用”开启“代码工作工具”后重试 |
| 看得到模式，模型列表为空 | 查外挂后缀、所在层级、同名 ID、实际 `DSH_HOME`、目录覆盖及插件报错。复制完重启宿主 |
| 命令行能测，Desktop 报 401/403 | 确认 Desktop 从新进程继承了正确的凭据变量，远端地址与账号对应 |
| 首轮正常，续聊丢失或串话 | 无状态服务必须传入历史。服务端维护会话时，正确映射 `session` 标识并在下一轮回传 |
| 出字很慢、一次性出现或中途断流 | 核对代理缓冲、`text/event-stream`、SSE 空行边界、增量字段及真实终止事件 |
| 只看到模型 API 的回答 | 确认调用的是执行目标工作流的 Agent 服务地址，核对它收到的任务记录 |

回退时，移出本次新增的外挂及独占依赖并重启。需要完全停用时在对应宿主的插件页禁用或移除 SSE Agent。保留 `.tgz` 以便重新安装。

<a id="local-example"></a>
## 本机回显示例

在单独的 PowerShell 窗口启动随包提供的示例服务。它只监听本机 `127.0.0.1:7461`。保持此窗口开启。

```powershell
& "$HOME\DSH-SSE\dsh-sse-connect\Start.cmd" --example
```

另开一个 PowerShell 窗口，运行下列命令。为了避免示例覆盖真实配置，使用单独的暂存目录。

```powershell
$root = Join-Path $HOME 'DSH-SSE'
$kit = Join-Path $root 'dsh-sse-connect'
$check = Join-Path $kit 'Start.cmd'
$pkg = Join-Path $kit 'dsh-sse-agent-0.5.1.tgz'
$stage = Join-Path $root 'example-only'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -LiteralPath "$kit\scripts\runtime\examples\adapters\simple.agent.json" -Destination $stage
$id = 'simple'
& $check --agent $id --adapters $stage --live --suite smoke
```

接着执行第 5 节的复制命令。插件已启用时，完全重启 DSH 即可。在第 6 节选择 **示例 · 字段映射**。发送“你好”，应收到“收到：你好”。示例只回显本轮消息，不能通过需要记忆的 `core` 套组。

![DSH 通过本地 SSE 服务收到回显回复](images/web-echo.png)

试完后按 Ctrl+C 停止示例服务，将 `simple.agent.json` 从 `$dest` 移出，执行 `$stage = Join-Path $root 'adapters'`，再按第 2 节接入自己的 Agent。已安装的插件可继续使用，复制新外挂后重启 DSH 即可。
