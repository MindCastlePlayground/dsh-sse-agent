#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { startDemo } from './demo.mjs';
import { checkHost } from './host.mjs';
import { scenarios } from './presets.mjs';

const help = [
  'DSH SSE Agent 接入测试（Node.js 22+）',
  '  dsh-sse-check --demo [--suite smoke|core|full]',
  '  dsh-sse-check --agent ID [--adapters 目录] [--config 配置文件]',
  '    [--replay 文件.sse --expect 预期片段 | --live [--suite smoke|core|full]]',
  '    [--with usage,remote,tool,live,question,permission,image] [--profile 文件.json]',
  '    [--first-ms 15000] [--gap-ms 15000] [--timeout-ms 60000] [--dsh-cli 路径] [--json]',
  '',
  '默认仅加载指定外挂。--adapters 可重复。仅运行可信外挂，JavaScript 具有本机权限。',
  '--demo 使用本机示例，默认 full。--replay 仅回放一次响应。',
  '--live 会向目标服务发送测试消息，默认 core，可能产生费用或触发远端行为。',
  '--verify-direct 在 live core/full 中核对目标原生会话历史。',
  '--dsh-cli 指定 DSH 的 lib/bin.js，额外发送 1 或 4 轮消息，使用临时 Web 配置。',
].join('\n');
const string = { type: 'string' };
const flag = { type: 'boolean' };
const args = process.argv.slice(2);
const json = args.includes('--json');
const signal = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => signal.abort());
const rows = [];
function report(row) {
  rows.push(row);
  if (json) return;
  const timing = row.elapsedMs === undefined ? '' : '  ' + row.elapsedMs + ' ms';
  const deltas = row.firstMs === undefined ? '' :
    '  首段 ' + row.firstMs + ' ms  最大间隔 ' + row.maxGapMs + ' ms  正文 ' + row.deltas + ' 段';
  const decision = row.permissionOutcome === 'cancelled' ? '  原生审批被拒绝后已中止' : '';
  console.log((row.ok ? '通过' : '失败') + '  ' + row.id + timing + deltas + decision + (row.code ? '  ' + row.code : ''));
}

function requireArg(ok) {
  if (!ok) throw new Error('ARGUMENTS');
}
async function parse() {
  const { values: v } = parseArgs({ args, options: {
    help: { ...flag, short: 'h' }, json: flag, demo: flag, live: flag, agent: string,
    adapters: { ...string, multiple: true }, config: string, replay: string, expect: string,
    suite: string, with: string, profile: string, 'dsh-cli': string, 'verify-direct': flag,
    'first-ms': string, 'gap-ms': string, 'timeout-ms': string,
  } });
  if (v.help) return;
  for (const value of Object.values(v).flat()) requireArg(typeof value !== 'string' || value.trim());
  const mode = v.demo ? 'demo' : v.live ? 'live' : v.replay ? 'replay' : 'offline';
  requireArg(v.demo ? !v.agent && !v.config && !v.adapters && !v.live && !v.replay : Boolean(v.agent));
  requireArg(Boolean(v.replay) === Boolean(v.expect) && !(v.live && v.replay));
  requireArg(!v.profile || v.live);
  requireArg(!v['verify-direct'] || (v.live && !v.demo && !v.replay && ['core', 'full'].includes(v.suite ?? 'core')));
  requireArg(!v.with || v.suite !== 'full');
  if (!v.demo && !v.live) requireArg(!v.suite && !v.with && !v['dsh-cli'] && !v['first-ms'] && !v['gap-ms']);
  if (v['dsh-cli']) requireArg((await stat(v['dsh-cli'])).isFile());
  function budget(name, defaultMs) {
    const n = v[name] ?? String(defaultMs);
    requireArg(/^[1-9]\d*$/.test(n) && Number(n) <= 2147470000);
    return Number(n);
  }
  const profile = v.profile && JSON.parse((await readFile(v.profile, 'utf8')).replace(/^\uFEFF/, ''));
  const spec = { demo: v.demo, suite: v.suite ?? (v.demo && !v.with ? 'full' : 'core'), with: v.with, profile };
  const cases = v.demo || v.live ? scenarios(spec) : v.replay ? [
    { id: 'replay', session: 'replay', prompt: 'DSH SSE replay', expect: v.expect },
  ] : [];
  return {
    mode, cases, verifyDirect: v['verify-direct'], agent: v.agent, config: v.config && resolve(v.config), dirs: (v.adapters ?? []).map(d => resolve(d)),
    replay: v.replay && resolve(v.replay), cli: v['dsh-cli'] && resolve(v['dsh-cli']),
    firstMs: budget('first-ms', 15000), gapMs: budget('gap-ms', 15000), timeoutMs: budget('timeout-ms', 60000),
    hostCases: v['dsh-cli'] && scenarios(spec).filter(c => ['hello', 'remember', 'isolate', 'recall'].includes(c.id)),
  };
}

// Isolate addon console output from the result stream and bound even a non-cooperative codec.
async function run(options) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
    workerData: options, stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let timer, current = 'catalog';
  let abort;
  try {
    await new Promise(done => {
      let finished = false;
      function finish(row) {
        if (finished) return;
        finished = true;
        if (row) report(row);
        done();
      }
      const fail = code => finish({ id: current, ok: false, code });
      function start(id, ms) {
        current = id;
        clearTimeout(timer);
        timer = setTimeout(() => fail(signal.signal.aborted ? 'CANCELLED' : 'TIMEOUT'), ms);
      }
      abort = () => { worker.postMessage('cancel'); start(current, 6000); };
      start(current, options.timeoutMs);
      signal.signal.addEventListener('abort', abort, { once: true });
      if (signal.signal.aborted) abort();
      worker.on('message', row => {
        if (finished) return;
        if (row.done) return finish();
        if (row.start) return start(row.start, options.timeoutMs + 6000);
        if (!row.ok) return finish(row);
        report(row);
      });
      worker.once('error', () => fail('WORKER'));
      worker.once('exit', () => fail('WORKER'));
    });
  } finally {
    clearTimeout(timer);
    signal.signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

async function main() {
  let options;
  try { options = await parse(); }
  catch {
    if (json) console.log(JSON.stringify({ ok: false, code: 'ARGUMENTS' }));
    else console.error('参数、测试配置或 DSH 入口无效。\n' + help);
    return 2;
  }
  if (!options) { console.log(help); return 0; }
  const { mode } = options;
  let demo;
  const passed = () => rows.every(row => row.ok);
  if (!json) console.log('模式 ' + mode + (mode === 'offline' ? '（只检查加载，未测试接口）' : ''));
  try {
    if (mode === 'demo') {
      demo = await startDemo();
      Object.assign(options, { agent: demo.agent, dirs: [demo.dir] });
    }
    await run(options);
    if (demo && passed() && options.cases.some(c => c.id === 'cancel')) {
      const ok = demo.cancellations === 1;
      report({ id: 'cancel.received', ok, ...(!ok && { code: 'CANCEL_CONTROL' }) });
    }
    if (passed() && options.cli && !signal.signal.aborted) {
      if (!json) console.log('正在使用临时 DSH Web 配置验证会话。');
      try {
        const result = await checkHost({ ...options, cases: options.hostCases, signal: signal.signal });
        for (const row of result) report({ ...row, id: 'host.' + row.id, ok: true });
      } catch (error) {
        for (const row of error.completed ?? []) report({ ...row, id: 'host.' + row.id, ok: true });
        report({ id: error.caseId ? 'host.' + error.caseId : 'host', ok: false,
          code: error.stage ? 'HOST_' + error.stage.toUpperCase() : 'HOST' });
      }
    }
  } catch {
    report({ id: 'runner', ok: false, code: 'RUNNER' });
  } finally {
    try { await demo?.close(); }
    catch { report({ id: 'cleanup', ok: false, code: 'CLEANUP' }); }
  }
  if (signal.signal.aborted && passed()) report({ id: 'runner', ok: false, code: 'CANCELLED' });
  const expected = ['catalog', ...options.cases.flatMap(c => options.verifyDirect && c.id === 'recall' ? [c.id, 'direct'] : [c.id]), ...(options.hostCases ?? []).map(c => 'host.' + c.id)];
  const skipped = expected.filter(id => !rows.some(row => row.id === id));
  const ok = passed() && !skipped.length;
  if (json) console.log(JSON.stringify({ mode, ok, results: rows, skipped }));
  else if (skipped.length) console.log('未执行  ' + skipped.join(', '));
  return ok ? 0 : 1;
}

process.exitCode = await main();
