# 把你自己接入 DeepSeek Harness

这是收到接入请求的 Agent 的执行入口。请直接在 DSH 主机上完成安装与验证，用户无需预先下载仓库、安装 Skill 或运行命令。

## 1. 定位主机并取得套件

先确认自己可以在用户的 DSH 主机上执行命令和写入文件。只读网页或隔离云沙箱无法直接改变用户电脑。在不同机器上时，使用已授权的目标主机连接，按 DSH 进程所在位置解析接口 URL 和文件路径。缺少这条连接时，先在可访问的项目里完成适配和接口检查，明确告知还缺哪项权限。

选择一段在本机执行。命令下载固定版本的发布文件，校验后再启动。无需从源码构建。保留解压目录路径，跨终端使用绝对路径。

### Windows x64 · PowerShell

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$work = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sse-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$zip = Join-Path $work 'kit.zip'
$url = 'https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect-win-x64.zip'
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne '5a0695f071553c887bf1f50d2e4409600f324a27b65cdb1d0815bac6ab3a5e99') { throw 'ZIP checksum mismatch' }
Expand-Archive -LiteralPath $zip -DestinationPath $work
$kit = Join-Path $work 'dsh-sse-connect'
$start = Join-Path $kit 'Start.cmd'
Write-Output $kit
& $start --inspect --json
if ($LASTEXITCODE -ne 0) { throw 'Inspect failed. Check the preceding JSON.' }
```

### macOS / Linux · sh

```sh
set -eu
work=$(mktemp -d)
curl -fLsS --proto '=https' --proto-redir '=https' 'https://github.com/MindCastlePlayground/dsh-sse-agent/releases/download/v0.5.1/dsh-sse-connect.zip' -o "$work/kit.zip"
if command -v sha256sum >/dev/null; then sum=$(sha256sum "$work/kit.zip"); else sum=$(shasum -a 256 "$work/kit.zip"); fi
test "${sum%% *}" = '4a8c52316c783fc9926f4212a6ef28bae88b3743d201ae7e6e7649741050b4bc' || { echo 'ZIP checksum mismatch' >&2; exit 1; }
unzip -q "$work/kit.zip" -d "$work"
kit="$work/dsh-sse-connect"
printf '%s\n' "$kit"
sh "$kit/Start.command" --inspect --json
```

Windows 离线版自带运行时。轻量版复用 Desktop 或 Node.js 22+。使用 GitHub 连接器时也可直接获取[该版附件](https://github.com/MindCastlePlayground/dsh-sse-agent/releases/tag/v0.5.1)，核对以上对应摘要。不要执行未经校验的远程脚本。

若 PowerShell 下载遇到 TLS 或代理错误，使用当前环境已获准访问 GitHub 的 HTTPS 客户端下载同一地址，例如 `curl.exe -fLsS --proto "=https" --proto-redir "=https" $url -o $zip`。保留证书验证，下载成功后继续从 SHA-256 检查开始。若已有校验通过的套件，直接复用。

核对 `target`、`home`、`profile`、`destination`。已明确指定的环境优先。默认沿用 `DSH_PROFILE`，未设置时优先识别 Desktop。若自动识别不符，给识别与接入命令同时加上对应参数。

- Desktop 可指定 `--target desktop --desktop-exe "DeepSeek Harness 可执行文件的绝对路径"`。
- Web 可指定 `--target web --dsh-cli "已安装的 @deepseek-ai/dsh/lib/bin.js 绝对路径"`。Web 使用 Desktop 附带的 CLI 时改用 `--target web --desktop-exe "应用可执行文件的绝对路径"`。仅有 Web CLI 时，确保它能找到自己所需的 pnpm。
- 如果早期 Desktop 不支持管理命令，使用已授权的宿主 `plugin_manager` 安装本包并启用，保留安装包供包管理器复用。若需手动验证，参照[独立验证流程](docs/checks.md)，不要把 Web 的结果算作旧版 Desktop 安装成功。
- 自定义数据目录用该宿主已有的 `DSH_HOME`。不要重置其他配置，也不要因失败切换到另一套配置宣告成功。

若 `--inspect` 返回 `DSH_RUNTIME`，先确认当前会话有权启动 DSH 的子进程。某些编程工具的沙箱允许下载与解压，但会阻止进程启动。看到 `spawn EPERM` 等权限错误时，通过工具正常的授权流程取得执行权限，使用同一个 `DSH_HOME` 重试识别即可，无需重新下载。若进程可运行，再核对实际安装位置、宿主版本和配置文件。仅能浏览网页的 Agent 需要在 DSH 主机上有执行能力的助手配合。

## 2. 用你自己的接口制作外挂

优先保留[双方的原生行为](docs/direct.md)。找到用户直接使用你时的真实会话入口，保留你的身份、模型、工具、权限与历史。能保存会话时使用 `delivery: "direct"`，只提交本轮原始输入，按原生 ID 续聊。别添加提示前缀、重放历史或把提问和工具结果拼成用户消息。目录只在获得共享授权时用 `workspace: "session"` 传递。服务自己执行的操作遵循服务自身的权限策略。

将你实际支持的流式回复、用量、工具进度、提问、审批和停止分别接入 DSH 对应功能。服务端执行过的操作只展示，不能在 DSH 再执行。审批与表单交给用户决策，禁止代答。OpenCode 2.x 可核对套件内 `scripts/runtime/examples/opencode` 的[现成外挂](examples/opencode/opencode.agent.mjs)，接口一致时直接复用。

读取刚解压的 `dsh-sse-connect/SKILL.md`，按其中的协议说明工作。接口细节以你的源码、实际文档或脱敏请求与回包为准。确认鉴权、历史或远端会话、正文增量、工具归属、取消、明确的成功与错误事件。仅从已有授权环境中读取凭据并按变量名引用，禁止输出其值。

在自己的项目里新建一个**仅供交付**的目录。顶层放 `<唯一名称>.agent.json` 或 `<唯一名称>.agent.mjs`，依赖放入独立子目录。可直接使用内置协议、声明式字段映射或 JS 外挂。不要把项目根目录、密钥、日志、测试样本或链接放进交付目录。启动并保持真实服务可用，确保 DSH 进程可访问它及必要的凭据。不要修改 DSH 或插件核心。

若只有 CLI 或 SDK，在获准的项目中通过它的实际执行入口提供流式桥接，保留会话与取消行为。若只有封闭的聊天窗口，缺少可调用入口，明确报告需要哪份接口文档或权限。不要将演示服务、底层模型或模拟结果当成你自己。

## 3. 执行安装和验证

将 `my-agent` 和目录替换为上一步产物。仅向有权发送合成消息的服务执行 `--live`，它可能消耗额度。对于会自动执行外部操作的 Agent，使用隔离测试账号或已授权的安全工作区。不要为测试启用额外的本地工具。

```powershell
& $start --connect --agent my-agent --adapters "交付目录的绝对路径" --live --json
```

```sh
sh "$kit/Start.command" --connect --agent my-agent --adapters "/absolute/path/to/adapters" --live --json
```

原生历史可读取时，实现 `readSession` 并在上面的命令追加 `--verify-direct`。比对接口和隔离 DSH 两组测试会话，确认 `directVerified: true`。此检查只读本次测试会话，无需多发模型请求。无法读回时说明该项未验证，禁止用请求缓存替代原生记录。

按已声明的能力追加 `--with usage,remote` 等，专用 Agent 可用 `--profile` 指定[测试提示与预期](docs/checks.md)。默认包含一次首轮测试，合计 7 条直接请求和 4 条隔离 DSH 消息，扩展另计。无需重复跑 smoke 或 core。

接入命令先检查文件和实际协议，再部署外挂、调用 DSH 的插件管理命令安装启用本地包，最后用安装好的插件启动临时 DSH 会话。对已经安装的同版插件会复用或启用，已有其他外挂不会被替换。失败时查 `stage`、`code` 和首个失败场景，修复自己的实现后继续。真正的交付目录与已安装同名文件内容不同时，核对归属，禁止覆盖他人的文件。

## 4. 确认用户能用

首次启动 Desktop 时，先看用户实际看到的窗口。若欢迎页仍要求登录，请告诉用户完成 DSH 登录后再进入新会话。安装、隔离宿主收发成功与用户已能进入聊天窗口要分别报告。后台渲染进程能回复消息，也不能说明已完成登录。

- 用你实际支持的一项交互验证往返，例如在 DSH 里回答原生提问，确认结果进入你自己的会话。可从原生客户端续聊时，在一个专用测试会话里交叉提问。分别说明两端实测的能力、未验证项和权限差异。
- 检查退出码为 0，`ok`、`enabled` 为真，`stage` 为 `complete`。核对 `agent`、`installedVersion`、`checks` 和 `host` 四轮结果。`--inspect`、示例或离线回放不代表目标服务已接通。
- `activation: "saved"` 表示选定配置已保存。实际对话验证使用临时 Web 配置，保护用户已有会话。若可调用目标 DSH 的 `plugin_manager`，核对组合包、提供方和预设，按宿主能力重载。只在用户授权范围内正常启动或重启目标宿主，保留正在进行的任务，不强行终止进程。实际窗口已打开时，确认新会话能选中目标模型并收到回复。无法验证窗口时明确说明。
- 向用户报告已连接的 Agent 显示名、模型 ID、所在宿主、服务保持运行的方式以及验证范围。入口为 **新会话 → SSE Agent**。输入框右下角显示 **请选择模型** 时直接选你的显示名。已有默认模型时，点当前模型名，再点 **模型** 进入列表。必要时仅说明仍需用户处理的登录、权限或安全重启。不要把密钥、会话原文、终端完整日志发给用户。
- 发布包缓存位于 `$DSH_HOME/sse-agent/packages`。只要服务、外挂与依赖都已独立部署，即可清理本次下载的临时目录。回退时仅移出本次新增的外挂，其他 Agent 可能仍在使用共享插件。
