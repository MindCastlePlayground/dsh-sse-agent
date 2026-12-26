import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../lib/adapter.js';
import { routes, DISPLAY, PROVIDER } from '../lib/config.js';

const agent = { session: { id: 'session' } };
const tool = name => ({ name, description: name, parameters: { type: 'object' } });
const options = overrides => ({ provider: PROVIDER, model: 'remote', sessionId: 'session',
  messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'Hello' }] }], ...overrides });
const streamResponse = (events, tail = '') => new Response(events.map(e =>
  'data: ' + JSON.stringify(e) + '\n\n').join('') + tail, { headers: { 'content-type': 'text/event-stream' } });
const collect = async stream => { const result = []; for await (const chunk of stream) result.push(chunk); return result; };
const finish = chunks => chunks.findLast(c => c.type === 'finish');
const text = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
const callId = chunks => chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block.id;
function fixture(events, route = {}, services = {}) {
  const requests = [];
  const catalog = routes({ agents: [{ id: 'remote', url: 'https://agent.invalid/stream', ...route }] });
  const ctx = { agents: { get: id => id === 'session' ? agent : undefined }, get: key => services[key],
    logger: { warn() {} } };
  const fetch = async (url, init) => {
    const req = { url: String(url), ...init, body: init.body && JSON.parse(init.body) };
    requests.push(req);
    if (req.url.endsWith('/reply') || req.url.endsWith('/cancel')) return new Response('{}');
    return typeof events === 'function' ? events(req) : streamResponse(events);
  };
  return { ...createAdapter(ctx, catalog, { fetch }), requests, ctx };
}

test('agent-v1 streams reasoning, text, usage and a committed delta cursor', async () => {
  const f = fixture([{ type: 'session', id: 'server' }, { type: 'reasoning', text: 'think' },
    { type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: 5, reasoningTokens: 2 } }, { type: 'done' }], { history: 'delta' });
  const chunks = await collect(f.adapter.stream(options()));
  assert.equal(text(chunks), 'Hello');
  assert.equal(chunks.find(c => c.type === 'reasoning-delta').text, 'think');
  assert.deepEqual(chunks.find(c => c.type === 'usage').usage, { inputTokens: 4, outputTokens: 5, reasoningTokens: 2 });
  const state = finish(chunks).replayState;
  assert.equal(state.response.remoteSessionId, 'server');
  const original = options();
  await collect(f.adapter.stream(options({ messages: [...original.messages,
    { role: 'assistant', source: { provider: PROVIDER, model: 'remote', replayState: state }, content: [{ type: 'text', text: 'Hello' }] },
    { role: 'user', content: [{ type: 'text', text: 'Next' }] }] })));
  assert.equal(f.requests[1].body.remoteSessionId, 'server');
  assert.deepEqual(f.requests[1].body.messages.map(m => m.content[0].text), ['Next']);
  assert.notEqual(f.requests[0].body.runId, f.requests[1].body.runId);
  assert.equal(f.requests[0].redirect, 'error');
});

test('parallel remote tools share one stream, display results and resume without another POST', async () => {
  const f = fixture([{ type: 'tool.start', id: 'a', name: 'A' }, { type: 'tool.start', id: 'b', name: 'B' },
    { type: 'tool.delta', id: 'b', text: 'two' }, { type: 'tool.result', id: 'b' },
    { type: 'tool.result', id: 'a', output: 'one' }, { type: 'text', text: 'finished' }, { type: 'done' }]);
  const first = await collect(f.adapter.stream(options()));
  const a = callId(first);
  assert.equal(finish(first).replayState.response.pending, true);
  assert.equal(f.displayed({ agent, name: DISPLAY, callId: 'wrong' }), undefined);
  assert.equal(f.displayed({ agent: { ...agent }, name: DISPLAY, callId: a }), undefined);
  const runA = f.displayed({ agent, name: DISPLAY, callId: a });
  assert.equal((await runA.result()).content[0].text, 'one');
  const second = await collect(f.adapter.stream(options()));
  const b = callId(second);
  assert.notEqual(a, b);
  assert.equal((await f.displayed({ agent, name: DISPLAY, callId: b }).result()).content[0].text, 'two');
  const third = await collect(f.adapter.stream(options()));
  assert.equal(text(third), 'finished');
  assert.equal(finish(third).replayState.response.pending, false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.displayed({ agent, name: DISPLAY, callId: b }), undefined);
});

test('allowlisted local calls are returned to DSH and tool results are sent in the next request', async () => {
  let n = 0;
  const f = fixture(() => streamResponse(n++ ? [{ type: 'text', text: 'ok' }, { type: 'done' }] :
    [{ type: 'tool.call', id: 'local', name: 'read', arguments: { path: 'x' } }, { type: 'done' }]), { allowTools: ['read'] });
  const first = await collect(f.adapter.stream(options({ tools: [tool('read'), tool('write'), tool(DISPLAY)] })));
  assert.deepEqual(f.requests[0].body.tools.map(t => t.name), ['read']);
  assert.equal(callId(first), 'local');
  const second = await collect(f.adapter.stream(options({ messages: [...options().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'local', name: 'read', arguments: '{"path":"x"}' }] },
    { role: 'tool', toolCallId: 'local', isError: true, content: [{ type: 'text', text: 'denied' }] }] })));
  assert.equal(text(second), 'ok');
  assert.equal(f.requests[1].body.messages.at(-1).isError, true);
  assert.equal(f.requests[1].body.messages.at(-1).toolCallId, 'local');
});

test('unknown or duplicate local calls and truncated outputs cannot execute', async () => {
  for (const events of [
    [{ type: 'tool.call', id: 'x', name: 'write', arguments: {} }, { type: 'done' }],
    [{ type: 'tool.call', id: 'x', name: 'read', arguments: {} }, { type: 'tool.call', id: 'x', name: 'read', arguments: {} }],
    [{ type: 'tool.call', id: 'x', name: 'read', arguments: {} }, { type: 'done', reason: 'max-tokens' }],
  ]) {
    const f = fixture(events, { allowTools: ['read'] });
    await assert.rejects(collect(f.adapter.stream(options({ tools: [tool('read')] }))));
    assert.equal(f.requests.length, 1);
  }
});

test('native approval and questions reply over same-origin controls; denial stays denied', async () => {
  const seen = [];
  const f = fixture([{ type: 'permission', id: 'p', reason: 'Allow action?' },
    { type: 'question', id: 'q', questions: [{ id: 'q1', question: 'Which?' }] },
    { type: 'text', text: 'ok' }, { type: 'done' }], { replyUrl: '/reply' }, {
    approval: { async request(arg) { seen.push(arg); return 'denied'; } },
    userQuestions: { async ask(arg) { seen.push(arg); return { answers: { q1: 'A' } }; } },
  });
  assert.equal(text(await collect(f.adapter.stream(options()))), 'ok');
  assert.equal(seen[0].agent, agent);
  assert.equal(seen[1].questions[0].question, 'Which?');
  assert.equal(f.requests[1].body.approved, false);
  assert.deepEqual(f.requests[2].body.answers, { q1: 'A' });
  const missing = fixture([{ type: 'permission', id: 'p', reason: 'x' }]);
  await assert.rejects(collect(missing.adapter.stream(options())));
});

test('premature EOF and failed remote display do not silently replay', async () => {
  const f = fixture([{ type: 'text', text: 'partial' }]);
  await assert.rejects(collect(f.adapter.stream(options())), /断开/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.adapter.providerRetryPolicy().maxRetries, 0);
  const g = fixture([{ type: 'tool.start', id: 'x', name: 'remote' }]);
  const first = await collect(g.adapter.stream(options()));
  assert.equal((await g.displayed({ agent, name: DISPLAY, callId: callId(first) }).result()).isError, true);
  await assert.rejects(collect(g.adapter.stream(options())), /断开/);
  assert.equal(g.requests.length, 1);
});

test('mapped protocol projects request and events; unknown extensions follow policy', async () => {
  const mapping = { request: { body: { prompt: { $: 'prompt' }, sid: { $: 'sessionId' } } }, eventKey: 'data.kind',
    events: { token: { type: 'text', text: { $: 'data.value' } }, end: { type: 'done' } } };
  const f = fixture([{ kind: 'token', value: 'mapped' }, { kind: 'future', n: 1 }, { kind: 'end' }],
    { protocol: 'mapped', mapping });
  const chunks = await collect(f.adapter.stream(options()));
  assert.equal(f.requests[0].body.prompt, 'Hello');
  assert.equal(text(chunks), 'mapped');
  assert.equal(finish(chunks).replayState.response.extensions[0].name, 'future');
  const g = fixture([{ kind: 'future' }], { protocol: 'mapped', mapping, unknown: 'error' });
  await assert.rejects(collect(g.adapter.stream(options())), /未映射/);
});

test('provider, session, pending replay and credential boundaries', async () => {
  const f = fixture([{ type: 'text', text: 'ok' }, { type: 'done' }]);
  await assert.rejects(collect(f.adapter.stream(options({ provider: 'other' }))));
  await assert.rejects(collect(f.adapter.stream(options({ purpose: 'title' }))));
  assert.equal(f.requests.length, 0);
  const g = fixture([], { tokenEnv: 'DSH_TEST_MISSING_CREDENTIAL_8E5C' });
  await assert.rejects(collect(g.adapter.stream(options())), /未设置/);
  assert.equal(g.requests.length, 0);
  assert.throws(() => routes({ agents: [{ id: 'x', url: 'https://a.invalid', replyUrl: 'https://b.invalid' }] }), /其他源/);
  const state = { version: 1, key: routes({ agents: [{ id: 'remote', url: 'https://agent.invalid/stream' }] }).get('remote').key,
    sessionId: 'session', pending: true };
  await assert.rejects(collect(f.adapter.stream(options({ messages: [...options().messages,
    { role: 'assistant', source: { provider: PROVIDER, model: 'remote', replayState: { response: state } }, content: [] }] }))), /不能.*重发/);
  assert.equal(f.requests.length, 0);
  await collect(f.adapter.stream(options({ messages: [...options().messages,
    { role: 'assistant', source: { provider: PROVIDER, model: 'remote', replayState: { response: state } }, content: [] },
    { role: 'user', content: [{ type: 'text', text: 'new request' }] }] })));
  assert.deepEqual(f.requests[0].body.messages.map(m => m.content[0].text), ['new request']);
});

test('credentials stay in request headers and HTTP errors do not expose response bodies', async () => {
  const key = 'DSH_TEST_BRIDGE_TOKEN_77D1';
  const previous = process.env[key];
  process.env[key] = 'test-secret';
  try {
    const f = fixture(() => new Response('sensitive server detail', { status: 401 }), { tokenEnv: key });
    await assert.rejects(collect(f.adapter.stream(options())), error => /401/.test(error.message) && !/sensitive|test-secret/.test(error.message));
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers.get('authorization'), 'Bearer test-secret');
    assert.equal(JSON.stringify(f.requests[0].body).includes('test-secret'), false);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test('a paused session rejects concurrent streams and dispose cancels once', async () => {
  const f = fixture([{ type: 'tool.start', id: 'x', name: 'remote' }, { type: 'tool.result', id: 'x', output: 'ok' },
    { type: 'done' }], { cancelUrl: '/cancel' });
  const first = await collect(f.adapter.stream(options()));
  await assert.rejects(collect(f.adapter.stream(options({ model: 'missing' }))));
  assert.ok(f.displayed({ agent, name: DISPLAY, callId: callId(first) }));
  const pending = f.adapter.stream(options());
  const next = pending.next();
  await next;
  await assert.rejects(collect(f.adapter.stream(options())), /同一会话/);
  await pending.return();
  await f.dispose();
  const g = fixture([{ type: 'tool.start', id: 'y', name: 'remote' }], { cancelUrl: '/cancel' });
  await collect(g.adapter.stream(options()));
  await g.dispose();
  assert.equal(g.requests.filter(r => r.url.endsWith('/cancel')).length, 1);
});

test('abort propagates and closes an open stream without repeating the request', async () => {
  const controller = new AbortController();
  const f = fixture(() => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode('data: {"type":"text","text":"partial"}\n\n'));
  } }), { headers: { 'content-type': 'text/event-stream' } }), { cancelUrl: '/cancel' });
  const stream = f.adapter.stream(options({ signal: controller.signal }));
  await stream.next();
  controller.abort(new Error('stop'));
  await assert.rejects(stream.next(), /stop/);
  await f.dispose();
  assert.equal(f.requests.filter(r => r.url.endsWith('/stream')).length, 1);
  assert.equal(f.requests.filter(r => r.url.endsWith('/cancel')).length, 1);
});
