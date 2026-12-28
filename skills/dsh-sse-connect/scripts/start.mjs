import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
const runtime = existsSync(join(kit, 'scripts/runtime/package.json')) ? join(kit, 'scripts/runtime') : resolve(kit, '../..');
const windows = process.platform === 'win32';
const interactive = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI;

function copy(value) {
  const options = { input: value, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 4000 };
  if (windows) {
    // Send the exact text on stdin. A path, including any shell metacharacters, is never a command.
    const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; [Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'],
    options).status === 0;
  }
  if (process.platform === 'darwin') return spawnSync('/usr/bin/pbcopy', [], options).status === 0;
  return spawnSync('wl-copy', [], options).status === 0 ||
    spawnSync('xclip', ['-selection', 'clipboard'], options).status === 0;
}

function instruction() {
  const start = join(kit, windows ? 'Start.cmd' : 'Start.command');
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const destination = process.env.DSH_SSE_CONFIG || process.env.DSH_SSE_ADAPTERS
    ? '当前 DSH 已配置的外挂目录' : join(home, 'sse-agent', 'adapters');
  return [
    '请读取「' + join(kit, 'SKILL.md') + '」，按自己的真实接口把你接入 DeepSeek Harness。',
    '优先复用原生会话、模型、工具与权限，保留用户原文并接通 DSH 的原生交互。可读回原生历史时使用 --verify-direct 核对两端。',
    '在自己的项目中新增独立外挂，若需编译或打包依赖，请自行完成并交付可直接运行的文件。不要改 DSH 或插件核心。凭据仅通过环境变量引用。',
    '使用「' + start + '」执行 --inspect --json。若能管理本机 DSH 且获准测试，按 Skill 使用 --connect 自动验证接口、安装启用并验证 DSH 会话。',
    '默认目标为「' + destination + '」，以 --inspect 实际结果为准，保留已有文件。',
    '无法在目标机安装时交付可直接复制的外挂目录。说明模型 ID、服务启动方式、所需环境变量、验证结果和未通过项。',
  ].join('');
}

async function start() {
  const { name, version } = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8'));
  const archive = join(kit, name + '-' + version + '.tgz');
  const plugin = existsSync(archive) ? archive : runtime;
  const prompt = instruction();
  console.log('\nDSH SSE Agent ' + version + '\n\n正在运行本机自检，不向目标 Agent 发送请求。');
  const result = spawnSync(process.execPath, [join(kit, 'scripts/check.mjs'), '--demo', '--json'],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  let report;
  try { report = JSON.parse(result.stdout); } catch { /* A broken or incomplete ZIP has no report. */ }
  if (result.status !== 0 || !report?.ok || !report.results?.length) {
    const failed = report?.results?.find(row => !row.ok);
    const reason = failed ? failed.id + ' / ' + failed.code :
      result.error?.code ? '无法启动本机检查进程，' + result.error.code : '请确认已完整解压文件。';
    console.error('自检失败。' + reason);
    return 1;
  }
  console.log('本机自检通过，共 ' + report.results.length + ' 项。目标 Agent 还需单独验证。\n');
  console.log('1  在 DSH 的“插件 → 添加插件”中粘贴以下路径，安装后点“立即启用”。\n' + plugin);
  console.log('\n2  将接入指令发给能读取本机文件的目标 Agent。跨机器使用时，请把完整压缩包交给对方解压后运行。');
  console.log('\n3  外挂安装完成后重启 DSH，新建会话，选择“SSE Agent”模式和目标模型。\n');
  if (!interactive) {
    console.log(prompt);
    return 0;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const choice = (await terminal.question('[1] 复制插件路径  [2] 复制接入指令  [回车] 退出  > ')).trim();
      if (choice === '' || choice.toLowerCase() === 'q') break;
      if (!['1', '2'].includes(choice)) continue;
      const value = choice === '1' ? plugin : prompt;
      if (copy(value)) console.log(choice === '1' ? '已复制插件路径。' : '已复制接入指令。');
      else console.log('系统剪贴板不可用，请手动复制下方文字。\n' + value);
    }
  } finally {
    terminal.close();
  }
  return 0;
}

if (['--inspect', '--connect'].includes(process.argv[2])) {
  const { connect } = await import(pathToFileURL(join(runtime, 'checks/connect.mjs')).href);
  process.exitCode = await connect(kit, process.argv.slice(2));
} else if (process.argv.length === 2) {
  process.exitCode = await start();
} else if (process.argv.length === 3 && process.argv[2] === '--example') {
  const { demoServer } = await import(pathToFileURL(join(runtime, 'examples/server.mjs')).href);
  const server = demoServer();
  server.once('error', error => {
    console.error('本机示例无法启动，端口 7461。' + error.code);
    process.exitCode = 1;
  });
  server.listen(7461, '127.0.0.1', () => console.log('回显示例已启动 http://127.0.0.1:7461/chat  按 Ctrl+C 停止。'));
} else {
  await import('./check.mjs');
}
