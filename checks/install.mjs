import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const profileScript = fileURLToPath(new URL('profile.cjs', import.meta.url));
const plugin = 'dsh-sse-agent';
export const fail = code => Object.assign(new Error(code), { code });
const json = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const hash = data => createHash('sha256').update(data).digest('hex');
const onPath = () => (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);

function desktopPaths(exe) {
  const resources = process.platform === 'darwin' ? join(dirname(exe), '../Resources') : join(dirname(exe), 'resources');
  const packages = join(resources, 'app.asar/dsh/node_modules/@deepseek-ai');
  return { executable: exe, desktop: true, root: join(packages, 'dsh'), cli: join(packages, 'dsh-desktop-host/lib/cli.js') };
}

function desktop() {
  const candidates = [];
  const env = process.env;
  if (env.DSH_NODE_EXECUTABLE && isAbsolute(env.DSH_NODE_EXECUTABLE) &&
      /^(DeepSeek Harness(\.exe)?|deepseek-harness)$/i.test(basename(env.DSH_NODE_EXECUTABLE))) {
    candidates.push(env.DSH_NODE_EXECUTABLE);
  }
  if (process.platform === 'win32') {
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs/DeepSeek Harness/DeepSeek Harness.exe'));
    if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, 'DeepSeek Harness/DeepSeek Harness.exe'));
    for (const path of onPath()) if (/resources[\\/]runtime[\\/]cli[\\/]bin[\\/]?$/i.test(path)) {
      candidates.push(resolve(path, '../../../../DeepSeek Harness.exe'));
    }
  } else if (process.platform === 'darwin') {
    for (const base of ['/Applications', join(homedir(), 'Applications')]) {
      candidates.push(join(base, 'DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'));
    }
  } else {
    for (const base of ['/opt/DeepSeek Harness', '/opt/deepseek-harness', '/usr/lib/deepseek-harness',
      '/usr/lib64/deepseek-harness']) candidates.push(join(base, 'deepseek-harness'), join(base, 'DeepSeek Harness'));
  }
  return candidates.find(file => isAbsolute(file) && existsSync(file));
}

function npmCli() {
  const candidates = [];
  const install = process.env.DSH_INSTALL_DIR;
  if (install && isAbsolute(install)) candidates.push(join(install, 'lib/bin.js'));
  for (const dir of onPath()) {
    if (process.platform !== 'win32' && existsSync(join(dir, 'dsh'))) {
      const path = realpathSync(join(dir, 'dsh'));
      if (path.endsWith('/@deepseek-ai/dsh/lib/bin.js')) candidates.push(path);
    }
    candidates.push(join(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
      join(dir, '../lib/node_modules/@deepseek-ai/dsh/lib/bin.js'));
  }
  return candidates.find(file => existsSync(file));
}

async function run(runtime, args, code, timeout = 30000) {
  const env = { ...process.env, DSH_HOME: runtime.home, SSE_CONNECT_CLI: runtime.cli };
  if (runtime.agent) env.SSE_CONNECT_AGENT = runtime.agent;
  if (runtime.desktop) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  try {
    const { stdout } = await exec(runtime.executable, ['--expose-internals', ...args], {
      env, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (error.killed) throw fail('DSH_TIMEOUT');
    if (code === 'PLUGIN_INSTALL' && /pnpm was not found|spawn pnpm ENOENT/i.test(error.stderr)) throw fail('PNPM');
    // DSH logs and package-manager errors can include private repository URLs.
    throw fail(code);
  }
}

function profile(runtime, action, code) {
  return run(runtime, [profileScript, runtime.root, runtime.target, action], code);
}

async function readSettings(runtime, action) {
  const result = await profile(runtime, action, 'DSH_RUNTIME');
  let info;
  try { info = JSON.parse(result); } catch { throw fail('DSH_RUNTIME'); }
  if (!info.cli || !info.version) throw fail('DSH_RUNTIME');
  if (info.disabled || info.conflict) throw fail('PROFILE_OVERRIDE');
  return info;
}

export async function discover({ target, desktopExe, cli, agent }) {
  const exe = desktopExe ? resolve(desktopExe) : !cli && desktop();
  target ??= cli ? 'web' : desktopExe ? 'desktop' : process.env.DSH_PROFILE || (exe ? 'desktop' : 'web');
  if (!['web', 'desktop'].includes(target) || (target === 'desktop' && cli)) throw fail('TARGET');
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  if (!isAbsolute(home)) throw fail('HOME');
  const dir = join(home, 'profiles', target);
  if (process.env.DSH_PROFILE_DIR && resolve(process.env.DSH_PROFILE_DIR) !== resolve(dir)) throw fail('PROFILE_MISMATCH');
  const available = cli ? resolve(cli) : target === 'web' && !desktopExe && npmCli();
  const runtime = available
    ? { desktop: false, executable: process.execPath, cli: available, root: dirname(dirname(available)) }
    : exe && desktopPaths(exe);
  if (!runtime || !existsSync(runtime.executable) || (!runtime.desktop && !existsSync(runtime.cli))) throw fail('DSH_MISSING');
  Object.assign(runtime, { home, dir, target, agent });
  const { version, dirs, inline } = await readSettings(runtime, 'inspect');
  return { ...runtime, version, dirs, inline };
}

export async function inventory(runtime) {
  const file = join(runtime.dir, 'package.json');
  const location = join(runtime.dir, 'node_modules', plugin);
  const manifest = existsSync(file) ? await json(file) : undefined;
  const pkg = existsSync(join(location, 'package.json')) ? await json(join(location, 'package.json')) : undefined;
  const selected = manifest?.dsh?.profile?.bundles?.includes(plugin) ?? false;
  const version = pkg?.name === plugin ? pkg.version : undefined;
  return { initialized: !!manifest, location, version, spec: manifest?.dependencies?.[plugin], selected };
}

export async function artifact(kit, version) {
  const filename = plugin + '-' + version + '.tgz';
  try {
    const data = await readFile(join(kit, filename));
    const expected = (await readFile(join(kit, 'scripts/plugin.sha256'), 'utf8')).trim();
    if (hash(data) === expected) return { filename, data };
  } catch { /* Only publisher-created kits contain the archive and its digest. */ }
  throw fail('ARCHIVE');
}

// pnpm records file: dependencies. Keep the verified archive outside the disposable download.
async function retain(home, { filename, data }) {
  const dir = join(home, 'sse-agent/packages');
  const path = join(dir, filename);
  await mkdir(dir, { recursive: true });
  try { await writeFile(path, data, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await readFile(path)).equals(data)) throw fail('ARCHIVE_CONFLICT');
  }
  return path;
}

export function installationAction(current, version) {
  if (current.version === version && current.spec) return current.selected ? 'reuse' : 'enable';
  if (!current.version && !current.spec) return 'install';
  const packed = /^(?:file:.*[\\/]|file:|https:\/\/github\.com\/MindCastlePlayground\/dsh-sse-agent\/releases\/download\/v[^/]+\/)dsh-sse-agent-(\d+\.\d+\.\d+)\.tgz$/.exec(current.spec ?? '');
  if (!packed || (current.version && current.version !== packed[1]) ||
      packed[1].localeCompare(version, 'en', { numeric: true }) > 0) throw fail('PLUGIN_CONFLICT');
  return 'upgrade';
}

export async function install(runtime, archive, version) {
  const current = await inventory(runtime);
  const action = installationAction(current, version);
  if (action === 'install' || action === 'upgrade') {
    const path = await retain(runtime.home, archive);
    if (!current.initialized && runtime.target === 'desktop') {
      await profile(runtime, 'initialize', 'DESKTOP_INIT');
    }
    await run(runtime, [runtime.cli, 'plugin', '--profile', runtime.target, 'add', path], 'PLUGIN_INSTALL', 240000);
  }
  let result = await inventory(runtime);
  if (result.version !== version || !result.spec) throw fail('PLUGIN_VERSION');
  if (!result.selected) {
    await profile(runtime, 'enable', 'PLUGIN_ENABLE');
    result = await inventory(runtime);
  }
  if (!result.selected) throw fail('PLUGIN_ENABLE');
  const verified = await readSettings(runtime, 'verify');
  if (JSON.stringify(verified.dirs) !== JSON.stringify(runtime.dirs) || verified.inline !== runtime.inline) {
    throw fail('PROFILE_OVERRIDE');
  }
  return result.location;
}
