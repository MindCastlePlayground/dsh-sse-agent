import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const validPath = value => typeof value === 'string' && isAbsolute(value);
const fail = () => new Error('DSH 宿主验证失败，请检查路由配置和 DSH 版本');

// No request data is passed to the CLI or its output streams.
export async function checkHost({ cli, desktopExe, source = root, environment = process.env,
  agent, dirs = [], config, cases, timeoutMs = 60000, signal, verifyDirect = false }) {
  if (!validPath(cli) || typeof agent !== 'string' || !agent || !Array.isArray(dirs) ||
      dirs.some(dir => !validPath(dir)) || (config !== undefined && !validPath(config)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      !Array.isArray(cases) || !cases.length || cases.some(c => !c ||
        ['id', 'session', 'prompt', 'expect'].some(k => typeof c[k] !== 'string') ||
        (c.forbid !== undefined && typeof c.forbid !== 'string'))) throw fail();
  if (signal?.aborted) throw new Error('DSH 宿主验证已取消');
  const home = await mkdtemp(join(tmpdir(), 'dsh-sse-check-'));
  let child;
  let timer;
  let abort;
  let stopped = false;
  let diagnostic;
  const stop = () => {
    if (stopped || !child?.pid) return;
    stopped = true;
    if (process.platform === 'win32') {
      const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore', timeout: 5000,
      });
      if (killed.status !== 0) child.kill('SIGKILL');
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  try {
    const profile = join(home, 'profiles', 'web');
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    if (manifest.name !== 'dsh-sse-agent' || !Array.isArray(manifest.files) ||
        manifest.files.some(item => typeof item !== 'string' || !/^[\w-][\w.-]*$/.test(item))) throw fail();
    const installed = join(profile, 'node_modules', manifest.name);
    await mkdir(installed, { recursive: true });
    for (const item of ['package.json', ...manifest.files]) {
      await cp(join(source, item), join(installed, item), { recursive: true });
    }
    await writeFile(join(profile, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web', private: true, dependencies: { [manifest.name]: manifest.version },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', manifest.name] } },
    }));
    const work = join(home, 'work');
    const addons = join(home, 'probe-addons');
    await mkdir(work);
    await mkdir(addons);
    await writeFile(join(addons, 'probe.agent.mjs'),
      `export { apiVersion, register } from ${JSON.stringify(pathToFileURL(join(installed, 'checks', 'host-probe.mjs')).href)};\n`);
    const dataFile = join(home, 'input.json');
    const resultFile = join(home, 'result.jsonl');
    await writeFile(dataFile, JSON.stringify({ agent, dirs, config, verifyDirect, originalConfig: environment.DSH_SSE_CONFIG,
      originalAdapters: environment.DSH_SSE_ADAPTERS, originalHome: environment.DSH_HOME, cases, timeoutMs }), { mode: 0o600 });
    const patch = join(home, 'probe.json');
    await writeFile(patch, JSON.stringify([
      ...['session-title-llm', 'session-title-first-prompt-llm', 'session-title-all-prompts-llm']
        .map(id => ({ id, disabled: true })),
      { insert: [{ id: 'sse-host-check', name: join(installed, 'checks', 'host-probe.mjs') }] },
    ]));
    const env = { ...environment, DSH_HOME: home, DSH_SSE_ADAPTERS: addons,
      SSE_HOST_ORIGINAL_URL: environment.DSH_SSE_URL,
      SSE_HOST_DATA: dataFile, SSE_HOST_RESULT: resultFile, SSE_HOST_WORK: work };
    for (const key of ['DSH_SSE_CONFIG', 'DSH_SSE_URL', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'ELECTRON_RUN_AS_NODE']) delete env[key];
    if (desktopExe) env.ELECTRON_RUN_AS_NODE = '1';
    child = spawn(desktopExe ?? process.execPath, ['--expose-internals', cli, 'web', '--patch', patch, '--no-open', '--port', '0'], {
      env, cwd: work, windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore',
    });
    const closed = new Promise((resolve, reject) => {
      child.once('error', () => reject(fail()));
      child.once('close', (code, sig) => resolve({ code, sig }));
    });
    abort = stop;
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) stop();
    timer = setTimeout(stop, Math.min(2147483647, timeoutMs * cases.length + 30000));
    const { code } = await closed;
    if (signal?.aborted) throw new Error('DSH 宿主验证已取消');
    if (stopped) throw fail();
    // Only fixed labels and validated timings may cross the process boundary.
    const rows = (await readFile(resultFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const last = rows.at(-1);
    if (code !== 0 && ['session', 'prompt', 'timeout', 'completion', 'model', 'text', 'direct'].includes(last.failure)) {
      rows.pop();
      if (last.index !== rows.length || !cases[last.index]) throw fail();
    }
    if (rows.length > cases.length || rows.some((r, i) => r.index !== i || !Number.isFinite(r.elapsedMs))) throw fail();
    const completed = rows.map((r, i) => ({ id: cases[i].id, elapsedMs: r.elapsedMs }));
    if (code !== 0 || rows.length !== cases.length) {
      diagnostic = Object.assign(fail(), { completed });
      if (last.index === rows.length) Object.assign(diagnostic, { caseId: cases[last.index].id, stage: last.failure });
      throw diagnostic;
    }
    return completed;
  } catch (error) {
    if (signal?.aborted) throw new Error('DSH 宿主验证已取消');
    throw diagnostic ?? fail();
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    if (child && child.exitCode === null && child.signalCode === null) stop();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
