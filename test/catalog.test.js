import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalog, createCodec } from '../lib/sdk.js';
import { createAdapter } from '../lib/adapter.js';
import { PROVIDER, DISPLAY } from '../lib/config.js';

async function directory(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'sse-catalog-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const manifest = { apiVersion: 1, agents: [{ id: 'remote', url: 'https://example.invalid/start',
  protocol: 'custom', use: ['a', 'b'], replyUrl: '/reply' }] };
const provider = `
export const apiVersion = 1;
export function register(api) {
  api.protocol('custom', () => ({
    async *stream(input, wire) {
      const response = await wire.json({ url: '/prepare', rawBody: 'raw' });
      for await (const frame of wire.frames({ url: '/events/' + response.id, method: 'GET' })) {
        const e = JSON.parse(frame.data);
        if (e.type === 'done') { yield e; return; }
        yield e;
      }
    },
    extensions: { approval: async (data, ctx) => {
      await ctx.reply(data.id, { ok: true });
      return [{ type: 'card', kind: 'custom-kind', title: 'Report', data: data.id }];
    } },
  }));
  for (const name of ['a', 'b']) api.decorate(name, codec => ({
    ...codec, checkpoint: () => (codec.checkpoint?.() ?? '') + name,
  }));
}`;

test('declarations bind after registration, decorators are ordered and catalogs isolated', async t => {
  const dir = await directory(t, { '01.agent.json': manifest, '02.agent.mjs': provider });
  const one = await loadCatalog({ adapterDirs: [dir] }, {});
  const two = await loadCatalog({ adapterDirs: [dir], agents: [{ id: 'other', url: 'https://example.invalid',
    protocol: 'agent-v1' }] }, {});
  assert.equal((await createCodec(one.get('remote'))).checkpoint(), 'ab');
  assert.equal((await createCodec(two.get('remote'))).checkpoint(), 'ab');
  assert.equal((await createCodec(two.get('other'))).checkpoint, undefined);
  assert.notEqual(await createCodec(one.get('remote')), await createCodec(one.get('remote')));
  await assert.rejects(loadCatalog({ adapterDirs: [], agents: [manifest.agents[0]] }, {}), /找不到 SSE 协议/);
});

test('additions compose onto an existing agent without changing it and are reversible', async t => {
  const agent = Object.freeze({ id: 'old', url: 'https://example.invalid' });
  const dir = await directory(t, {
    '01.agent.json': { apiVersion: 1, extend: { old: ['first'] } },
    '02.agent.mjs': `export const apiVersion = 1;
      export function register(api) {
        api.extend('old', ['second']);
        for (const name of ['first', 'second']) api.decorate(name, prev => ({
          ...prev, checkpoint: () => [...(prev.checkpoint?.() ?? []), name],
        }));
      }`,
  });
  const config = { agents: [agent] };
  const base = (await loadCatalog({ ...config, adapterDirs: [] })).get('old');
  const changed = (await loadCatalog(config, { DSH_SSE_ADAPTERS: dir })).get('old');
  assert.deepEqual((await createCodec(changed)).checkpoint(), ['first', 'second']);
  assert.notEqual(changed.key, base.key);
  assert.equal(agent.use, undefined);
  const restored = (await loadCatalog({ ...config, adapterDirs: [] })).get('old');
  assert.equal(restored.key, base.key);
  assert.equal((await createCodec(restored)).checkpoint, undefined);
  await assert.rejects(loadCatalog({ adapterDirs: [dir] }, {}), /找不到要扩展/);
});

test('duplicate names, built-in overrides and incompatible versions fail at load', async t => {
  for (const source of [
    'export const apiVersion=2; export function register() {}',
    "export const apiVersion=1; export function register(api) { api.protocol('agent-v1', () => ({})); }",
    "export const apiVersion=1; export function register(api) { api.decorate('x', () => ({})); api.decorate('x', () => ({})); }",
  ]) {
    const dir = await directory(t, { 'bad.agent.mjs': source });
    await assert.rejects(loadCatalog({ adapterDirs: [dir] }, {}), /apiVersion|重复/);
  }
});

test('custom stream and extension round trip without external requests', async t => {
  const dir = await directory(t, { '01.agent.json': manifest, '02.agent.mjs': provider });
  const catalog = await loadCatalog({ adapterDirs: [dir] }, {});
  const agent = { session: { id: 's' } };
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url: String(url), ...init });
    if (String(url).endsWith('/prepare')) return Response.json({ id: 'job' });
    if (String(url).endsWith('/reply')) return Response.json({});
    return new Response('data: {"type":"extension","name":"approval","data":{"id":"q"}}\n\ndata: {"type":"done"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const { adapter, displayed, dispose } = createAdapter({ agents: { get: () => agent }, get: () => undefined }, catalog, { fetch });
  const opts = { provider: PROVIDER, model: 'remote', sessionId: 's',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  const collect = async () => { const a = []; for await (const c of adapter.stream(opts)) a.push(c); return a; };
  try {
    const first = await collect();
    const call = first.find(c => c.type === 'block-end').block;
    assert.equal(JSON.parse(call.arguments).kind, 'custom-kind');
    assert.equal((await displayed({ agent, name: DISPLAY, callId: call.id }).result()).content[0].text, 'q');
    const last = await collect();
    assert.equal(last.at(-1).replayState.response.checkpoint, 'ab');
    assert.equal(requests[0].body, 'raw');
    assert.deepEqual(requests.map(r => r.url), ['https://example.invalid/prepare', 'https://example.invalid/events/job', 'https://example.invalid/reply']);
    assert.equal(JSON.parse(requests[2].body).type, 'extension.result');
  } finally { await dispose(); }
});

test('custom stream rejects cross-origin plans and premature EOF', async t => {
  for (const url of ['https://other.invalid/events', '/events']) {
    const source = `export const apiVersion=1; export function register(api) {
      api.protocol('custom', () => ({ async *stream(input, wire) {
        for await (const frame of wire.frames({ url: ${JSON.stringify(url)}, method: 'GET' })) yield {type:'text', text:frame.data};
      } }));
    }`;
    const dir = await directory(t, { 'x.agent.mjs': source });
    const catalog = await loadCatalog({ adapterDirs: [dir], agents: [{ id: 'r', protocol: 'custom', url: 'https://example.invalid' }] }, {});
    let count = 0;
    const { adapter, dispose } = createAdapter({ agents: { get: () => undefined } }, catalog, { fetch: async () => {
      count++; return new Response('data: hi\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
    const consume = async () => { for await (const c of adapter.stream({ provider: PROVIDER, model: 'r',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) void c; };
    try { await assert.rejects(consume(), url.startsWith('https:') ? /其他源/ : /提前结束/); }
    finally { await dispose(); }
    assert.equal(count, url.startsWith('https:') ? 0 : 1);
  }
});
