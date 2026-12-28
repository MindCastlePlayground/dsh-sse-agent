import test from 'node:test';
import assert from 'node:assert/strict';
import { interact } from '../lib/interactions.js';
import { displayPresentation } from '../lib/host.js';

const signal = new AbortController().signal;
const agent = { session: { id: 'session' } };
function fixture(services) {
  const replies = [];
  return { replies, ctx: { get: key => services[key] },
    wire: { canReply: true, async reply(value) { replies.push(value); } } };
}

test('questions use the native answer shape and preserve supported presentation fields', async () => {
  let request;
  const f = fixture({ userQuestions: { async ask(value) {
    request = value;
    return { answers: [{ id: 'plan', selected: ['Approve'] }] };
  } } });
  await interact(f.ctx, agent, { type: 'question', id: 'q', questions: [{ id: 'plan', question: 'Review?',
    header: 'Plan', detail: '## Proposed change', options: [{ label: 'Approve', description: 'Continue' }, { label: 'Revise' }],
    intent: { kind: 'plan-review', approve: 'Approve', callId: 'foreign' } }] }, f.wire, signal);
  assert.equal(request.agent, agent);
  assert.equal(request.signal, signal);
  assert.deepEqual(request.questions[0], { id: 'plan', question: 'Review?', header: 'Plan', detail: '## Proposed change',
    options: [{ label: 'Approve', description: 'Continue' }, { label: 'Revise' }],
    intent: { kind: 'plan-review', approve: 'Approve' } });
  assert.deepEqual(f.replies, [{ id: 'q', type: 'question.result', answers: [{ id: 'plan', selected: ['Approve'] }] }]);
});

test('approval intent accepts only a complete one-shot presentation and otherwise uses generic questions', async () => {
  const requests = [];
  const f = fixture({ userQuestions: { async ask(value) { requests.push(value); return { answers: [] }; } } });
  const q = { id: 'q1', question: 'Allow?', detail: 'Remote scope', options: [{ label: 'Yes' }, { label: 'No' }],
    intent: { kind: 'approval', approve: 'Yes', reject: 'No', subject: { name: 'Remote', icon: 'https://example.invalid/icon' } } };
  await interact(f.ctx, agent, { type: 'question', id: 'a', questions: [q] }, f.wire, signal);
  assert.deepEqual(requests[0].questions[0].intent, { kind: 'approval', approve: 'Yes', reject: 'No' });
  await interact(f.ctx, agent, { type: 'question', id: 'b', questions: [{ ...q, multiSelect: true }] }, f.wire, signal);
  await interact(f.ctx, agent, { type: 'question', id: 'c', questions: [{ ...q, intent: { kind: 'future' } }] }, f.wire, signal);
  await interact(f.ctx, agent, { type: 'question', id: 'd', questions: [{ ...q, detail: undefined }] }, f.wire, signal);
  for (const request of requests.slice(1)) assert.equal(request.questions[0].intent, undefined);
});

test('permission grants only an explicit native allowed-once decision', async () => {
  for (const outcome of ['allowed-once', 'rejected', 'cancelled', 'unavailable', undefined, true]) {
    let request;
    const f = fixture({ approval: { async request(value) { request = value; return outcome; } } });
    await interact(f.ctx, agent, { type: 'permission', id: 'p', reason: 'Remote operation' }, f.wire, signal);
    assert.equal(request.agent, agent);
    assert.equal(request.reason, 'Remote operation');
    assert.deepEqual(f.replies, [{ id: 'p', type: 'permission.result', approved: outcome === 'allowed-once' }]);
  }
});

test('native display is explicitly remote and never exposes raw arguments or local paths', () => {
  const args = { description: 'Search\nresults', kind: 'search', remoteId: 'private-id', input: { token: 'secret' } };
  const call = displayPresentation.presentCall(args);
  assert.deepEqual(call, { card: 'generic', title: 'Remote · Search results', kind: 'search' });
  assert.doesNotMatch(JSON.stringify(call), /private-id|secret/);
  assert.equal(displayPresentation.presentCall({ kind: 'terminal' }).kind, 'other');
  const result = { content: [{ type: 'text', text: 'Remote output' }], isError: false };
  assert.deepEqual(displayPresentation.presentResult(args, result), {
    card: 'generic', title: 'Remote · Search results', content: result.content,
  });
});
