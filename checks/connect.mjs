import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { settings } from '../lib/config.js';
import { planDeployment } from './deploy.mjs';
import { checkHost } from './host.mjs';
import { artifact, discover, fail, install, installationAction, inventory } from './install.mjs';
import { scenarios } from './presets.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const help = [
  'Start.cmd --inspect [--target desktop|web] [--json]',
  'Start.cmd --connect --agent ID --adapters 待交付目录 --live [--with usage,remote] [--profile 测试配置] [--json]',
  '可选 --verify-direct 核对目标原生会话历史。',
  '可选 --desktop-exe Desktop可执行文件 或 --dsh-cli npm安装的lib/bin.js，--first-ms、--gap-ms、--timeout-ms。',
  'macOS / Linux 使用 sh Start.command。--connect 会向目标发送测试请求，并安装插件与外挂。',
].join('\n');
const messages = {
  ARGUMENTS: '请检查接入参数。使用 --connect --help 查看用法。',
  DSH_MISSING: '找不到指定的 DSH。确认安装目录，或指定 --desktop-exe / --dsh-cli。',
  DSH_RUNTIME: '无法读取 DSH 0.2 至 0.4 的运行时，请核对可执行文件与 CLI 版本。',
  HOME: 'DSH_HOME 必须是绝对路径。',
  TARGET: '请选择 desktop 或 web。Desktop 需要它自己的运行时。',
  PROFILE_MISMATCH: '当前 DSH_PROFILE_DIR 与目标不一致，请从目标宿主的环境运行。',
  PROFILE_OVERRIDE: '宿主配置禁用了 SSE 入口、包含相同 ID 或在安装期间发生变化，请核对生效配置。',
  ADAPTERS: '实际外挂目录未配置或不可用，请检查 DSH_SSE_CONFIG 与 DSH_SSE_ADAPTERS。',
  ARCHIVE: '发布包缺失或校验失败，请完整解压 GitHub Release 的接入套件。',
  ARCHIVE_CONFLICT: '已有同名插件缓存内容不同，未覆盖。',
  DESKTOP_INIT: '该 Desktop 无法初始化配置，请由 Agent 启动一次 Desktop，正常退出后继续。',
  DSH_TIMEOUT: 'DSH 命令超时，请检查目标配置和插件管理日志。',
  PNPM: '当前 Web CLI 缺少 pnpm，请为该 CLI 准备所需运行时，或指定 Desktop 自带的执行文件。',
  PLUGIN_CONFLICT: '已安装其他来源或更新版本的插件，未替换。请核对插件来源与版本。',
  PLUGIN_INSTALL: 'DSH 安装命令失败，请检查目标配置的插件管理日志和包管理器。',
  PLUGIN_ENABLE: '插件已安装但尚未启用，请通过该宿主的 plugin_manager 启用组合包。',
  PLUGIN_VERSION: '未在目标配置中找到本次安装的插件版本。',
  CHECKS: '目标接口验证失败，请检查首个失败场景。',
  CATALOG: '部署后无法加载目标，请检查 ID 冲突及实际目录配置。',
  HOST: 'DSH 临时宿主验证失败，请检查已安装插件和目标协议。',
  CANCELLED: '接入已取消。',
  INTERNAL: '接入未完成，请检查当前阶段、目录权限及配置文件。',
};

function options(args) {
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const { values: v } = parseArgs({ args, options: {
    inspect: flag, connect: flag, live: flag, json: flag, 'verify-direct': flag, agent: string, adapters: string,
    target: string, 'desktop-exe': string, 'dsh-cli': string, profile: string, with: string,
    'first-ms': string, 'gap-ms': string, 'timeout-ms': string,
  } });
  if (!!v.inspect === !!v.connect || (v['desktop-exe'] && v['dsh-cli']) ||
      Object.values(v).some(x => typeof x === 'string' && !x.trim())) throw fail('ARGUMENTS');
  if (v.inspect && Object.keys(v).some(k => !['inspect', 'json', 'target', 'desktop-exe', 'dsh-cli'].includes(k))) {
    throw fail('ARGUMENTS');
  }
  if (v.connect && (!v.agent || !v.adapters || !v.live)) throw fail('ARGUMENTS');
  return v;
}

export function adapterDirectory(home, env = process.env, config = {}) {
  try {
    const configured = settings(config, env).adapterDirs ?? env.DSH_SSE_ADAPTERS?.split(delimiter);
    if (configured === undefined) return join(home, 'sse-agent/adapters');
    if (Array.isArray(configured) && configured.length && configured.every(p => typeof p === 'string' && isAbsolute(p))) {
      return configured[0];
    }
  } catch { /* Never include credentials or configuration content in diagnostics. */ }
  throw fail('ADAPTERS');
}

// Keep arbitrary adapter output and environment values out of the machine-readable report.
async function check(source, args, signal, env) {
  const child = spawn(process.execPath, [join(source, 'checks/agent.mjs'), ...args, '--json'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal, env,
  });
  let data = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', part => { data += part; });
  const status = await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  const report = JSON.parse(data);
  if (status === 2) throw fail('ARGUMENTS');
  return { ok: status === 0 && report.ok && report.results?.length > 0, rows: report.results };
}

async function setup(kit, v, result, step, signal) {
  step('inspect');
  const runtime = await discover({ target: v.target, desktopExe: v['desktop-exe'], cli: v['dsh-cli'], agent: v.agent });
  const destination = adapterDirectory(runtime.home, process.env, {
    ...(runtime.inline && { agents: [] }), ...(runtime.dirs !== undefined && { adapterDirs: runtime.dirs }),
  });
  const dirs = runtime.dirs ?? [];
  const env = { ...process.env, DSH_HOME: runtime.home };
  if (runtime.inline) {
    delete env.DSH_SSE_CONFIG;
    delete env.DSH_SSE_URL;
  }
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const state = await inventory(runtime);
  Object.assign(result, {
    target: runtime.target, dshVersion: runtime.version, home: runtime.home, profile: runtime.dir,
    destination, version, installedVersion: state.version ?? null, enabled: state.selected,
  });
  const archive = await artifact(kit, version);
  result.action = installationAction(state, version);
  if (v.inspect) return;

  const source = resolve(v.adapters);
  const pass = ['profile', 'with', 'first-ms', 'gap-ms', 'timeout-ms'].flatMap(k => v[k] ? ['--' + k, v[k]] : []);
  if (v['verify-direct']) pass.push('--verify-direct');
  result.agent = v.agent;
  step('plan');
  const plan = await planDeployment(source, destination);
  step('core');
  const core = await check(root, ['--agent', v.agent, '--adapters', source, '--live', '--suite', 'core', ...pass], signal, env);
  result.checks = core.rows;
  if (!core.ok || (v['verify-direct'] && !core.rows.some(row => row.id === 'direct' && row.ok))) throw fail('CHECKS');

  step('deploy');
  const rollback = await plan.apply();
  result.added = plan.added.length;
  result.unchanged = plan.unchanged.length;
  try {
    step('catalog');
    const catalog = await check(root, ['--agent', v.agent, ...dirs.flatMap(dir => ['--adapters', dir])], signal, env);
    if (!catalog.ok) throw fail('CATALOG');
    step('install');
    const installed = await install(runtime, archive, version);
    result.installedVersion = version;
    result.enabled = true;
    step('host');
    const profile = v.profile && JSON.parse((await readFile(v.profile, 'utf8')).replace(/^\uFEFF/, ''));
    const cases = scenarios({ suite: 'core', profile }).filter(c => ['hello', 'remember', 'isolate', 'recall'].includes(c.id));
    try {
      result.host = await checkHost({
        cli: runtime.cli, desktopExe: runtime.desktop ? runtime.executable : undefined,
        source: installed, agent: v.agent, dirs, cases, signal, environment: env, timeoutMs: Number(v['timeout-ms'] ?? 60000),
        verifyDirect: v['verify-direct'],
      });
    } catch (e) {
      result.host = e.completed ?? [];
      if (e.caseId) result.failedCase = e.caseId;
      if (e.stage) result.hostStage = e.stage;
      throw fail('HOST');
    }
    result.activation = 'saved';
    result.hostMode = 'isolated-web';
    if (v['verify-direct']) result.directVerified = true;
  } catch (error) {
    await rollback();
    result.rolledBack = true;
    const current = await inventory(runtime);
    result.installedVersion = current.version ?? null;
    result.enabled = current.selected;
    throw error;
  }
}

export async function connect(kit, args) {
  if (args.includes('--help')) { console.log(help); return 0; }
  const machine = args.includes('--json');
  const result = { ok: false, stage: 'arguments' };
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  function step(stage) {
    if (controller.signal.aborted) throw fail('CANCELLED');
    result.stage = stage;
    if (!machine) console.log('DSH SSE · ' + stage);
  }
  try {
    const v = options(args);
    await setup(kit, v, result, step, controller.signal);
    result.ok = true;
    result.stage = v.inspect ? 'inspect' : 'complete';
  } catch (error) {
    const code = controller.signal.aborted ? 'CANCELLED' : result.stage === 'arguments' ? 'ARGUMENTS' : error.code;
    const deploy = /^DEPLOY_[A-Z_]+$/.test(code);
    result.code = deploy || Object.hasOwn(messages, code) ? code : 'INTERNAL';
    result.message = deploy ? error.message : messages[result.code];
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (machine) console.log(JSON.stringify(result));
  else {
    if (result.home) console.log('DSH ' + result.dshVersion + ' · ' + result.target + '\n' + result.profile + '\n' + result.destination);
    const failed = result.checks?.find(row => !row.ok);
    if (failed) console.error(failed.id + ' · ' + failed.code);
    if (!result.ok) console.error(result.code + ' · ' + result.message);
    else if (result.host) console.log('已安装并启用，目标接口及隔离 DSH 会话通过。已打开的宿主仍需重载，选择 SSE Agent 和 ' + result.agent + '。');
    else console.log('SSE Agent ' + result.version + ' · ' + result.action);
  }
  return result.ok ? 0 : result.code === 'ARGUMENTS' ? 2 : 1;
}
