// Run against a packaged DSH CLI. The CLI gets a fresh home, a loopback server and disposable overlays.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../', import.meta.url));
const source = process.argv[3] ? resolve(process.argv[3]) : bundle;
const desktop = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness');
const cli = process.argv[2] ? resolve(process.argv[2]) :
  join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const home = await mkdtemp(join(tmpdir(), 'dsh-sse-host-'));
const requests = [];
let live;
let reply;
let alternate;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url === '/reply' && live) {
    reply = JSON.parse(body);
    res.writeHead(204).end();
    live.end('data: {"type":"text","text":"live answer"}\n\ndata: {"type":"done"}\n\n');
    return;
  }
  if (req.url === '/alternate') {
    alternate = { body, type: req.headers['content-type'], previous: req.headers['x-previous'] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: token\ndata: fourth answer\n\nevent: complete\ndata: OK\n\n');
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
    emit({ type: 'vendor.plan', data: { step: 1 } });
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
  const patch = join(home, 'probe.yml');
  const profile = join(home, 'profiles/web');
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const installed = join(profile, 'node_modules', manifest.name);
  await mkdir(installed, { recursive: true });
  for (const item of ['package.json', ...manifest.files]) {
    await cp(join(source, item), join(installed, item), { recursive: true });
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { [manifest.name]: manifest.version },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', manifest.name] } },
  }));
  const addons = join(home, 'sse-agent/adapters');
  await mkdir(addons, { recursive: true });
  await writeFile(join(addons, 'fixture.agent.mjs'), [
    'export const apiVersion = 1;',
    'export function register(api) {',
    '  api.protocol("fixture", api.builtins["agent-v1"]);',
    '  api.protocol("private", () => ({ async *stream(input, api) {',
    '    const rawBody = input.messages.at(-1).content[0].text;',
    '    const headers = { "x-previous": input.remoteSessionId ?? "none" };',
    '    for await (const frame of api.frames({ rawBody, headers })) {',
    '      if (frame.event === "token") yield { type: "text", text: frame.data };',
    '      if (frame.event === "complete") yield { type: "done" };',
    '    }',
    '  } }));',
    '  api.decorate("plans", codec => ({ ...codec, extensions: {',
    '    "vendor.plan": event => [{ type: "plan", data: event.data }],',
    '  } }));',
    '  api.agent(' + JSON.stringify({ id: 'fixture', url: 'http://127.0.0.1:' + port + '/run',
      protocol: 'fixture', delivery: 'direct', workspace: 'session', replyUrl: '/reply', allowTools: ['sse_fixture_echo'] }) + ');',
    '}',
  ].join('\n'));
  await writeFile(join(addons, 'z-alternate.agent.json'), JSON.stringify({ apiVersion: 1, extend: { fixture: ['plans'] }, agents: [
    { id: 'alt', url: 'http://127.0.0.1:' + port + '/alternate', protocol: 'private' },
  ] }));
  await writeFile(patch, JSON.stringify([
    { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'sse-fixture', name: join(bundle, 'test/probe.mjs') }] },
  ]));
  const env = { ...process.env, DSH_HOME: home, SSE_TEST_WORK: work };
  for (const key of Object.keys(env)) if (key.startsWith('DSH_SSE_')) delete env[key];
  if (!process.argv[2]) env.ELECTRON_RUN_AS_NODE = '1';
  const exe = process.argv[2] ? process.execPath : join(desktop, 'DeepSeek Harness.exe');
  const child = spawn(exe, ['--expose-internals', cli, 'web',
    '--patch', patch, '--no-open', '--port', '0'], { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const timeout = setTimeout(() => child.kill(), 60000);
  let pass = false;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
    const output = data.toString();
    if (output.includes('SSE_HOST_PASS')) pass = true;
    for (const line of output.split(/\r?\n/)) {
      if (/SSE_HOST_|error|fail|invalid|unable|cannot|unknown|unsupported|usage:|refused|not found|sse-agent|sse-fixture|never started/i.test(line)) console.log(line.slice(0, 500));
    }
  });
  const [code] = await once(child, 'close').finally(() => clearTimeout(timeout));
  assert.equal(code, 0, 'DSH exited before completing the probe');
  assert.ok(pass);
  assert.equal(requests.length, 4);
  assert.equal(alternate.body, 'question 4');
  assert.equal(alternate.previous, 'none');
  assert.match(alternate.type, /^text\/plain/);
  assert.equal(reply.id, 'live-1');
  assert.equal(reply.isError, false);
  assert.match(JSON.stringify(reply.content), /streamed/);
  assert.match(requests[0].ua, /deepseek-harness\//);
  assert.equal(requests[0].input.remoteSessionId, undefined);
  assert.equal(requests[0].input.workspace, work);
  assert.deepEqual(requests[0].input.messages.map(m => [m.role, m.content]), [['user', [{ type: 'text', text: 'question 1' }]]]);
  assert.deepEqual(requests[0].input.tools.map(t => t.name), ['sse_fixture_echo']);
  assert.equal(requests[1].input.remoteSessionId, 'remote-test');
  assert.deepEqual(requests[1].input.messages.map(m => m.role), ['user']);
  assert.equal(requests[2].input.remoteSessionId, 'remote-test');
  assert.equal(requests[2].input.messages.at(-1).toolCallId, 'host-1');
  assert.match(JSON.stringify(requests[2].input.messages.at(-1).content), /echoed/);
  console.log('DSH native preset / four turns / remote cards / tool loop / live reply / replay / switch passed', requests[0].ua);
} finally {
  server.closeAllConnections();
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 4 });
}
