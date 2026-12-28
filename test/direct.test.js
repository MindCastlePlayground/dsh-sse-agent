import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { makeInput } from '../lib/input.js';
import { DISPLAY, PROVIDER, routes } from '../lib/config.js';
import { Run } from '../lib/run.js';
import { a2a, agUI, mapped, userText } from '../lib/sdk.js';

const signal = new AbortController().signal;
const ctx = { agents: new Map([['local', { session: { header: { cwd: resolve('.') } } }]]) };
const route = (options = {}) => routes({ agents: [{ id: 'self', url: 'https://agent.invalid',
  delivery: 'direct', ...options }] }).get('self');
const text = text => ({ type: 'text', text });
const user = value => ({ role: 'user', source: { kind: 'user' }, content: [text(value)] });
const assistant = (r, content = [], override) => ({ role: 'assistant', content, source: {
  model: 'self', provider: PROVIDER, replayState: { response: { version: 1, sessionId: 'local',
    remoteSessionId: 'native', key: r.key, ...override } },
} });
const input = (r, messages, options) => makeInput(ctx, r, { sessionId: 'local',
  system: 'DSH system message', messages, ...options }, signal, {});

test('direct accepts only a stateful, incremental conversation and shares a directory by explicit request', async () => {
  for (const invalid of [{ history: 'full' }, { includeContext: true }, { workspace: true },
    { protocol: 'openai-chat', model: 'm' }, { protocol: 'anthropic', model: 'm' }]) {
    assert.throws(() => route(invalid), /direct|workspace/);
  }
  const basic = route();
  const shared = route({ workspace: 'session' });
  assert.equal(basic.history, 'delta');
  assert.notEqual(basic.key, shared.key);
  assert.notEqual(basic.key, route({ delivery: undefined, history: 'delta' }).key);
  assert.equal((await input(basic, [user('x')])).workspace, undefined);
  assert.equal((await input(shared, [user('x')])).workspace, resolve('.'));
  await assert.rejects(input(shared, [user('x')], { sessionId: 'unknown' }), /工作目录/);
});

test('direct never replays host context, goal, stale turns or another deployment as user text', async () => {
  const r = route();
  const messages = [user('old'), assistant(r, [text('answer')]),
    ...['system', 'developer'].map(role => ({ role, content: [text('hidden')] })),
    ...['goal', 'agent-message', 'compact-checkpoint', 'subagent-settled', 'context'].map(kind =>
      ({ ...user('injected'), source: { kind } })),
    { role: 'user', content: [text('  原\r\n'), text('文  ')] }];
  const value = await input(r, messages);
  assert.equal(userText(value), '  原\r\n文  ');
  assert.equal(value.remoteSessionId, 'native');
  for (const previous of [assistant(route({ scope: 'other' })), assistant(r, [], { sessionId: 'branch' }),
    { role: 'assistant', content: [text('not our answer')] }]) {
    const switched = await input(r, [user('old'), previous, ...messages.slice(2)]);
    assert.equal(userText(switched), userText(value));
    assert.equal(switched.remoteSessionId, undefined);
  }
  await assert.rejects(input(r, messages.slice(0, -1)), /用户输入/);
  await assert.rejects(input(r, [assistant(r, [], { remoteSessionId: undefined }), user('x')]), /原生会话标识/);
});

test('direct correlates only allowed local tool results, exactly once', async () => {
  const r = route({ allowTools: ['inspect'] });
  const ids = ['inspect', DISPLAY, 'unlisted'];
  const calls = ids.map(name => ({ type: 'tool-call', name, id: name }));
  const results = [...ids, 'unknown', 'inspect'].map(toolCallId =>
    ({ role: 'tool', toolCallId, content: [text('result')] }));
  const value = await input(r, [assistant(r, calls), ...results]);
  assert.deepEqual(value.messages.map(m => [m.role, m.toolCallId]), [['tool', 'inspect']]);
  assert.throws(() => userText(value), /纯文本/);
  await assert.rejects(input(r, [user('x'), ...results, { role: 'user', content: calls }]), /工具调用/);
});

test('an unanswered older turn cannot be resubmitted after a failure', async () => {
  const r = route();
  const old = { ...user('never replay'), id: 'failed' };
  const fresh = { ...user('only this'), id: 'current' };
  const events = [{ type: 'user/message', data: old }, { type: 'turn/end' },
    { type: 'turn/start' }, { type: 'user/message', data: fresh }, { type: 'request/header' }];
  const actor = { session: { snapshotEvents: () => events } };
  const next = await makeInput({ agents: new Map([['local', actor]]) }, r, { sessionId: 'local',
    messages: [assistant(r, [], { pending: true }), old, fresh] }, signal, {});
  assert.equal(userText(next), 'only this');
  assert.equal(next.remoteSessionId, 'native');
});

test('native cancellation stops the DSH turn without cancelling twice or discarding queued input', async () => {
  const r = route();
  const value = await input(r, [user('x')]);
  const events = [];
  const agent = { cancel: (cause, options) => events.push([cause.kind, options.keepInbox]) };
  const run = new Run(ctx, agent, r, value, {}, { complete: () => events.push('complete') }, signal);
  await assert.rejects(run.accept({ type: 'cancelled' }), { code: 'ABORTED' });
  assert.deepEqual(events, ['complete', ['hook', true]]);
  const stopped = [assistant(r, [], { pending: true }), { role: 'tool', content: [text('stale')] }];
  await assert.rejects(input(r, stopped), /不能.*重发/);
  const next = await input(r, [...stopped, user('next')]);
  assert.equal(userText(next), 'next');
  assert.equal(next.remoteSessionId, 'native');
});

test('direct mappings preserve structured messages or reject lossy single-prompt conversion', async () => {
  const r = route({ images: true });
  const prompt = key => mapped({ ...r, mapping: { request: { body: { $: key } }, events: {} } });
  const value = await input(r, [user('  first\n'), user('second')]);
  assert.throws(() => prompt('prompt').request(value), /纯文本/);
  assert.deepEqual(prompt('messages').request(value).body, value.messages);
  assert.throws(() => a2a(r).request(value), /Unsupported/);
  const photo = { role: 'user', content: [text('see '), { type: 'image', mimeType: 'image/png', data: 'AAA=' }] };
  assert.throws(() => userText({ messages: [photo] }), /纯文本/);
  const single = await input(r, [user('  文\n')]);
  assert.equal(prompt('prompt').request(single).body, '  文\n');
  assert.notEqual(agUI(r).request(single).body.threadId, single.sessionId);
  assert.equal(agUI(r).request({ ...single, remoteSessionId: 'native' }).body.threadId, 'native');
});

test('direct fails on missing or changed native identity, and commits request metadata only on completion', async () => {
  const r = route();
  const value = await input(r, [user('x')]);
  const run = new Run(ctx, undefined, r, value, {}, { complete() {} }, signal);
  await assert.rejects(run.accept({ type: 'done' }), /会话标识/);
  await run.accept({ type: 'session', id: 'native' });
  await assert.rejects(run.accept({ type: 'session', id: 'foreign' }), /切换/);
  await run.accept({ type: 'text', text: '答' });
  await run.accept({ type: 'done', requestId: 'request', traceId: 'trace' });
  const events = await Array.fromAsync(run.step({}));
  const finish = events.at(-1);
  assert.equal(finish.requestId, 'request');
  assert.equal(finish.traceId, 'trace');
  assert.equal(finish.replayState.response.remoteSessionId, 'native');
});
