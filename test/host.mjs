// Run against a packaged DSH CLI. The CLI gets a fresh home, a loopback server and disposable overlays.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness');
const cli = process.argv[2] ? resolve(process.argv[2]) :
  join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const home = await mkdtemp(join(tmpdir(), 'dsh-sse-host-'));
const requests = [];
let live;
let reply;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url === '/reply' && live) {
    reply = JSON.parse(body);
    res.writeHead(204).end();
    live.end('data: {"type":"text","text":"live answer"}\n\ndata: {"type":"done"}\n\n');
    return;
  }
  if (req.url !== '/run') { res.writeHead(404).end(); return; }
  const input = JSON.parse(body);
  requests.push({ input, ua: req.headers['user-agent'] });
  const n = requests.length;
  console.log('SSE request', n, input.messages.map(m => m.role).join(','));
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const emit = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
  if (n === 1) {
    emit({ type: 'session', id: 'remote-test' });
    emit({ type: 'reasoning', text: 'host fixture reasoning' });
    emit({ type: 'tool.start', id: 'remote-1', name: 'search', input: { term: 'x' } });
    emit({ type: 'tool.delta', id: 'remote-1', text: 'server result' });
    emit({ type: 'tool.result', id: 'remote-1' });
    emit({ type: 'plan', data: { step: 1 } });
    emit({ type: 'text', text: 'first ' });
    emit({ type: 'text', text: 'answer' });
    emit({ type: 'usage', usage: { inputTokens: 7, outputTokens: 4 } });
  } else if (n === 2) {
    emit({ type: 'tool.call', id: 'host-1', name: 'sse_fixture_echo', arguments: { value: 'echoed' } });
  } else if (n === 3) {
    emit({ type: 'text', text: 'second answer' });
  } else if (n === 4) {
    live = res;
    emit({ type: 'tool.request', id: 'live-1', name: 'sse_fixture_echo', arguments: { value: 'streamed' } });
    return;
  } else {
    emit({ type: 'error' });
  }
  emit({ type: 'done' });
  res.end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
const work = join(home, 'work');
try {
  await mkdir(work);
  const config = join(home, 'agents.json');
  const patch = join(home, 'probe.yml');
  // A --patch-only profile does not link packages. Resolve the two bundle entries locally.
  const plugin = join(home, 'bundle.yml');
  const source = await readFile(join(bundle, 'cordis.patch.yml'), 'utf8');
  await writeFile(plugin, source.replace(/^([ ]*name: )dsh-sse-agent(\/preset)?\s*$/gm,
    (_, prefix, preset) => prefix + JSON.stringify(join(bundle, preset ? 'preset.js' : 'index.js'))));
  await writeFile(config, JSON.stringify({ agents: [
    { id: 'fixture', url: 'http://127.0.0.1:' + port + '/run', history: 'delta', replyUrl: '/reply', allowTools: ['sse_fixture_echo'] },
  ] }));
  await writeFile(patch, JSON.stringify([
    { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'sse-fixture', name: join(bundle, 'test/probe.mjs') }] },
  ]));
  const env = { ...process.env, DSH_HOME: home, DSH_SSE_CONFIG: config, SSE_TEST_WORK: work };
  if (!process.argv[2]) env.ELECTRON_RUN_AS_NODE = '1';
  const exe = process.argv[2] ? process.execPath : join(desktop, 'DeepSeek Harness.exe');
  const child = spawn(exe, ['--expose-internals', cli, 'web', '--patch', plugin,
    '--patch', patch, '--no-open', '--port', '0'], { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const timeout = setTimeout(() => child.kill(), 60000);
  let pass = false;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
    const output = data.toString();
    if (output.includes('SSE_HOST_PASS')) pass = true;
    for (const line of output.split(/\r?\n/)) {
      if (/SSE_HOST_|error|fail|invalid|unable|cannot|unknown|unsupported|usage:|refused|not found/i.test(line)) console.log(line.slice(0, 500));
    }
  });
  const [code] = await once(child, 'close').finally(() => clearTimeout(timeout));
  assert.equal(code, 0, 'DSH exited before completing the probe');
  assert.ok(pass);
  assert.equal(requests.length, 4);
  assert.equal(reply.id, 'live-1');
  assert.equal(reply.isError, false);
  assert.match(JSON.stringify(reply.content), /streamed/);
  assert.match(requests[0].ua, /deepseek-harness\//);
  assert.equal(requests[0].input.remoteSessionId, undefined);
  assert.deepEqual(requests[0].input.tools.map(t => t.name), ['sse_fixture_echo']);
  assert.equal(requests[1].input.remoteSessionId, 'remote-test');
  assert.deepEqual(requests[1].input.messages.map(m => m.role), ['user']);
  assert.equal(requests[2].input.remoteSessionId, 'remote-test');
  assert.equal(requests[2].input.messages.at(-1).toolCallId, 'host-1');
  assert.match(JSON.stringify(requests[2].input.messages.at(-1).content), /echoed/);
  console.log('DSH native preset / three turns / remote cards / tool loop / live reply / replay passed', requests[0].ua);
} finally {
  server.closeAllConnections();
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 4 });
}
