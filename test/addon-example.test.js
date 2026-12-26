import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoServer } from '../examples/server.mjs';
import { createAdapter } from '../lib/adapter.js';
import { loadCatalog } from '../lib/catalog.js';
import { DISPLAY, PROVIDER } from '../lib/config.js';

test('copied standalone add-ons run against HTTP and restore a second turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sse-addons-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['demo.agent.mjs', 'simple.agent.json']) {
    await copyFile(fileURLToPath(new URL('../examples/adapters/' + name, import.meta.url)), join(dir, name));
  }
  const catalog = await loadCatalog({ adapterDirs: [dir] }, {});
  assert.deepEqual([...catalog.keys()].sort(), ['demo-jobs', 'simple']);

  const server = demoServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const seen = [];
  server.on('request', req => seen.push([req.method, req.url, req.headers['last-event-id']]));
  // Keep the example's published endpoint unchanged while using an ephemeral port in tests.
  const fetch = (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'http://127.0.0.1:7461');
    return globalThis.fetch(origin + target.pathname + target.search, options);
  };
  const agent = { session: { id: 'demo' } };
  const ctx = { agents: { get: () => agent }, get: () => undefined };
  const input = [{ role: 'user', content: [{ type: 'text', text: '示例' }] }];
  async function run(model, messages) {
    // Recreate the adapter each turn, as after a host restart.
    const { adapter, displayed, dispose } = createAdapter(ctx, catalog, { fetch });
    const result = [];
    try {
      for (;;) {
        const step = [];
        for await (const chunk of adapter.stream({ provider: PROVIDER, model, sessionId: 'demo', messages })) step.push(chunk);
        result.push(...step);
        if (step.at(-1).reason.kind !== 'tool-calls') return result;
        const callId = step.at(-2).block.id;
        const card = displayed({ agent, callId, name: DISPLAY });
        assert.ok(card);
        assert.match((await card.result()).content[0].text, /本地示例/);
      }
    } finally { await dispose(); }
  }

  const simple = await run('simple', input);
  assert.equal(simple.at(-2).block.text, '收到：示例');
  const first = await run('demo-jobs', input);
  assert.equal(first.at(-2).block.text, '已续接，第 1 轮。');
  const replayState = first.at(-1).replayState;
  assert.deepEqual(replayState.response.checkpoint, { revision: 1 });
  const second = await run('demo-jobs', [...input, { role: 'assistant', content: [first.at(-2).block],
    source: { provider: PROVIDER, model: 'demo-jobs', replayState } }, ...input]);
  assert.equal(second.at(-2).block.text, '已续接，第 2 轮。');
  assert.deepEqual(second.at(-1).replayState.response.checkpoint, { revision: 2 });
  assert.deepEqual(seen.map(([method,, id]) => [method, id]), [
    ['POST', undefined], ['POST', undefined], ['GET', undefined], ['GET', '1'],
    ['POST', undefined], ['GET', undefined], ['GET', '1'],
  ]);
  assert.equal(seen[2][1], seen[3][1]);
  assert.notEqual(seen[2][1], seen[5][1]);
});
