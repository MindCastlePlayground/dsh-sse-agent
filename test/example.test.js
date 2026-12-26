import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { demoServer } from '../examples/server.mjs';
import { createAdapter } from '../lib/adapter.js';
import { routes, PROVIDER, DISPLAY } from '../lib/config.js';

test('shipped examples map a real HTTP stream and resume only the existing job, including after adapter recreation', async t => {
  const server = demoServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const seen = [];
  server.on('request', r => seen.push([r.method, r.url, r.headers['last-event-id']]));
  const agent = { session: { id: 'demo' } };
  const ctx = { agents: { get: () => agent }, get: () => undefined };
  const input = [{ role: 'user', content: [{ type: 'text', text: '示例' }] }];
  const run = async (catalog, model, messages) => {
    const { adapter, displayed } = createAdapter(ctx, catalog);
    const result = [];
    const options = { provider: PROVIDER, model, sessionId: 'demo', messages };
    for (;;) {
      for await (const chunk of adapter.stream(options)) result.push(chunk);
      if (result.at(-1).reason.kind !== 'tool-calls') return result;
      const callId = result.at(-2).block.id;
      const card = displayed({ agent, callId, name: DISPLAY });
      assert.match((await card.result()).content[0].text, /本地示例/);
    }
  };
  const config = routes({}, { DSH_SSE_CONFIG: fileURLToPath(new URL('../examples/agents.json', import.meta.url)) });
  config.get('simple').url = origin + '/chat';
  const basic = await run(config, 'simple', input);
  assert.equal(basic.at(-2).block.text, '收到：示例');
  const jobs = routes({ agents: [{ id: 'jobs', url: origin + '/jobs',
    module: fileURLToPath(new URL('../examples/jobs.mjs', import.meta.url)) }] });
  const first = await run(jobs, 'jobs', input);
  assert.equal(first.at(-2).block.text, '已续接，第 1 轮。');
  const replayState = first.at(-1).replayState;
  assert.deepEqual(replayState.response.checkpoint, { revision: 1 });
  const second = await run(jobs, 'jobs', [...input, { role: 'assistant', content: [first.at(-2).block],
    source: { provider: PROVIDER, model: 'jobs', replayState } }, ...input]);
  assert.equal(second.at(-2).block.text, '已续接，第 2 轮。');
  assert.deepEqual(seen.map(([method,, id]) => [method, id]), [['POST'], ['POST'], ['GET'], ['GET', '1'],
    ['POST'], ['GET'], ['GET', '1']].map(([method, id]) => [method, id]));
  assert.equal(seen[2][1], seen[3][1]);
  assert.notEqual(seen[2][1], seen[5][1]);
});
