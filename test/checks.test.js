import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../checks/agent.mjs', import.meta.url));
const secret = 'test-secret-never-print';

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sse-check-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function invoke(dir, ...args) {
  // Never inherit the user's DSH configuration or credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DSH_/i.test(key)));
  Object.assign(env, { DSH_HOME: dir, SSE_CHECK_SECRET: secret });
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args, '--json'], {
      env, timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024,
    });
    assert.equal(stderr, '');
    return { exit: 0, raw: stdout, ...JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    assert.equal(error.stderr, '');
    return { exit: error.code, raw: error.stdout, ...JSON.parse(error.stdout) };
  }
}

async function service(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    handler(body, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}/run`, requests };
}

function echo(body, res) {
  const prompt = body.messages.findLast(m => m.role === 'user').content[0].text;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ type: 'text', text: prompt })}\n\ndata: {"type":"done"}\n\n`);
}

async function config(dir, url) {
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify({ agents: [{ id: 'local', url, tokenEnv: 'SSE_CHECK_SECRET' }] }));
  return file;
}

test('demo full exercises the shipped local protocol cases', async t => {
  const dir = await workspace(t);
  const result = await invoke(dir, '--demo');
  assert.equal(result.exit, 0, result.raw);
  assert.equal(result.mode, 'demo');
  assert.deepEqual(result.skipped, []);
  for (const id of ['catalog', 'hello', 'remember', 'isolate', 'recall', 'stream', 'cancel', 'cancel.received',
    'recover', 'usage', 'remote', 'tool', 'live', 'question', 'permission', 'image', 'error', 'eof', 'forbidden']) {
    assert.equal(result.results.find(r => r.id === id)?.ok, true, id);
  }
});

test('explicit adapters and config load offline without contacting the service', async t => {
  const dir = await workspace(t);
  const { url, requests } = await service(t, echo);
  const adapters = join(dir, 'adapters');
  await mkdir(adapters);
  await writeFile(join(adapters, 'local.agent.json'), JSON.stringify({ apiVersion: 1, agents: [{ id: 'addon', url }] }));
  const file = await config(dir, url);
  for (const id of ['local', 'addon']) {
    const result = await invoke(dir, '--agent', id, '--adapters', adapters, '--config', file);
    assert.equal(result.exit, 0, result.raw);
    assert.equal(result.mode, 'offline');
    assert.deepEqual(result.results.map(r => r.id), ['catalog']);
  }
  assert.equal(requests.length, 0);
  const missing = await invoke(dir, '--agent', 'addon', '--config', file);
  assert.equal(missing.results[0].code, 'NOT_FOUND');
});

test('offline blocks SDK fetch during registration and hides addon exceptions', async t => {
  const dir = await workspace(t);
  const { url, requests } = await service(t, echo);
  const addon = join(dir, 'test.agent.mjs');
  const args = ['--agent', 'local', '--adapters', dir, '--config', await config(dir, url)];
  await writeFile(addon, `export const apiVersion = 1;
    export async function register() { try { await fetch(${JSON.stringify(url)}); } catch {} }`);
  const blocked = await invoke(dir, ...args);
  assert.equal(blocked.results[0].code, 'OFFLINE_NETWORK');
  await writeFile(addon, `export const apiVersion = 1;
    export function register() { console.log(process.env.SSE_CHECK_SECRET); throw Error(process.env.SSE_CHECK_SECRET); }`);
  const failed = await invoke(dir, ...args);
  assert.equal(failed.results[0].code, 'CATALOG');
  assert.ok(!failed.raw.includes(secret));
  assert.equal(requests.length, 0);
});

test('one raw SSE replay succeeds and a truncated recording fails', async t => {
  const dir = await workspace(t);
  const file = await config(dir, 'http://127.0.0.1:1/run');
  const recording = join(dir, 'capture.sse');
  const args = ['--agent', 'local', '--config', file, '--replay', recording, '--expect', 'recorded'];
  await writeFile(recording, 'data: {"type":"text","text":"recorded"}\n\ndata: {"type":"done"}\n\n');
  const good = await invoke(dir, ...args);
  assert.equal(good.exit, 0, good.raw);
  assert.equal(good.mode, 'replay');
  await writeFile(recording, 'data: {"type":"text","text":"recorded"}\n\n');
  const bad = await invoke(dir, ...args);
  assert.equal(bad.exit, 1, bad.raw);
  assert.equal(bad.results.at(-1).ok, false);
  assert.ok(['EOF', 'PROTOCOL'].includes(bad.results.at(-1).code), bad.raw);
});

test('live smoke passes and core rejects a prompt-only echo at recall', async t => {
  const dir = await workspace(t);
  const { url, requests } = await service(t, echo);
  const file = await config(dir, url);
  const args = ['--agent', 'local', '--config', file, '--live'];
  const smoke = await invoke(dir, ...args, '--suite', 'smoke');
  assert.equal(smoke.exit, 0, smoke.raw);
  assert.deepEqual(smoke.results.map(r => r.id), ['catalog', 'hello']);
  const core = await invoke(dir, ...args, '--suite', 'core');
  assert.equal(core.exit, 1, core.raw);
  assert.equal(core.results.at(-1).id, 'recall');
  assert.equal(core.results.at(-1).code, 'ANSWER');
  assert.ok(core.skipped.includes('stream') && core.skipped.includes('recover'));
  assert.equal(requests.length, 5);
  assert.ok(!core.raw.includes(secret));
});

test('custom profile is applied and invalid profiles fail before requests', async t => {
  const dir = await workspace(t);
  const { url, requests } = await service(t, echo);
  const file = await config(dir, url);
  const profile = join(dir, 'profile.json');
  const args = ['--agent', 'local', '--config', file, '--live', '--suite', 'smoke', '--profile', profile];
  await writeFile(profile, JSON.stringify({ apiVersion: 1, cases: { hello: { prompt: 'custom {{token}}', expect: '{{token}}' } } }));
  const good = await invoke(dir, ...args);
  assert.equal(good.exit, 0, good.raw);
  assert.match(requests[0].messages.at(-1).content[0].text, /^custom DSH-/);
  for (const cases of [{ unknown: {} }, { hello: { prompt: 3 } }, { recall: { prompt: '{{token}}' } },
    { live: { expect: 'always' } }, { stream: null }]) {
    await writeFile(profile, JSON.stringify({ apiVersion: 1, cases }));
    const bad = await invoke(dir, ...args, '--suite', 'core');
    assert.equal(bad.exit, 2, bad.raw);
    assert.equal(bad.code, 'ARGUMENTS');
  }
  assert.equal(requests.length, 1);
});

test('timeout and remote exceptions produce bounded, redacted diagnostics', async t => {
  const dir = await workspace(t);
  const { url } = await service(t, (_body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"text","text":"partial"}\n\n');
  });
  const file = await config(dir, url);
  const result = await invoke(dir, '--agent', 'local', '--config', file, '--live', '--suite', 'smoke', '--timeout-ms', '250');
  assert.equal(result.exit, 1, result.raw);
  assert.equal(result.results.at(-1).code, 'TIMEOUT');
  const failing = await service(t, (_body, res) => res.writeHead(500).end(secret));
  await config(dir, failing.url);
  const failure = await invoke(dir, '--agent', 'local', '--config', file, '--live', '--suite', 'smoke');
  assert.equal(failure.exit, 1, failure.raw);
  assert.ok(!failure.raw.includes(secret));
});

test('image detects a text-only mapping even if the service echoes the token', async t => {
  const dir = await workspace(t);
  const { url } = await service(t, echo);
  const file = join(dir, 'text-only.json');
  const mapping = {
    request: { body: { messages: [{ role: 'user', content: [{ type: 'text', text: { $: 'prompt' } }] }] } },
    eventKey: 'data.type',
    events: { text: { type: 'text', text: { $: 'data.text' } }, done: { type: 'done' } },
  };
  await writeFile(file, JSON.stringify({ agents: [{ id: 'local', url, protocol: 'mapped', images: true, mapping }] }));
  const result = await invoke(dir, '--agent', 'local', '--config', file, '--live', '--suite', 'smoke', '--with', 'image');
  assert.equal(result.exit, 1, result.raw);
  assert.equal(result.results.at(-1).code, 'IMAGE_NOT_SENT');
});

test('the time between two text deltas is checked even on a correct answer', async t => {
  const dir = await workspace(t);
  const { url } = await service(t, (body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"text","text":"prefix"}\n\n');
    const part = JSON.stringify({ type: 'text', text: body.messages.at(-1).content[0].text });
    setTimeout(() => res.end('data: ' + part + '\n\ndata: {"type":"done"}\n\n'), 180);
  });
  const file = await config(dir, url);
  const result = await invoke(dir, '--agent', 'local', '--config', file, '--live', '--suite', 'smoke', '--gap-ms', '25');
  assert.equal(result.exit, 1, result.raw);
  assert.equal(result.results.at(-1).code, 'GAP_SLOW');
  assert.equal(result.results.at(-1).deltas, 2);
});

test('a host failure retains completed cases and skips only the remaining cases', async t => {
  const dir = await workspace(t);
  const probe = join(dir, 'probe.mjs');
  await writeFile(probe, `import { writeFileSync } from 'node:fs';
    const rows = [{ index: 0, elapsedMs: 8 }, { index: 1, failure: 'text' }];
    writeFileSync(process.env.SSE_HOST_RESULT, rows.map(row => JSON.stringify(row)).join('\\n'));
    process.exitCode = 1;`);
  const result = await invoke(dir, '--demo', '--suite', 'core', '--dsh-cli', probe);
  assert.equal(result.exit, 1, result.raw);
  assert.deepEqual(result.results.slice(-2), [
    { id: 'host.hello', ok: true, elapsedMs: 8 },
    { id: 'host.remember', ok: false, code: 'HOST_TEXT' },
  ]);
  assert.deepEqual(result.skipped, ['host.isolate', 'host.recall']);
});
