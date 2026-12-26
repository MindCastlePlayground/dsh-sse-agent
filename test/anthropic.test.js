import test from 'node:test';
import assert from 'node:assert/strict';
import { anthropic } from '../lib/anthropic.js';

const frame = (type, extra = {}) => ({ event: type, data: JSON.stringify({ type, ...extra }) });
const start = codec => codec.decode(frame('message_start', { message: { usage: {
  input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 3,
} } }));
const block = (codec, index, content_block) => codec.decode(frame('content_block_start', { index, content_block }));
const delta = (codec, index, delta) => codec.decode(frame('content_block_delta', { index, delta }));
const stop = (codec, index) => codec.decode(frame('content_block_stop', { index }));

test('request maps messages, tools, options and excludes host metadata', () => {
  const { headers, body } = anthropic().request({
    model: 'claude', sessionId: 's', runId: 'r', remoteSessionId: 'remote',
    reasoningEffort: 'high', stop: ['end'], tools: [{ name: 'find', description: 'Find', parameters: { type: 'object' } }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system' }] },
      { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'YWJj' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'find', arguments: '{"x":1}' }] },
      { role: 'tool', toolCallId: 'c', isError: true, content: [{ type: 'text', text: 'failed' }] },
    ],
  });
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.system[0].text, 'system');
  assert.equal(body.messages[0].content[0].source.type, 'base64');
  assert.deepEqual(body.messages[1].content[0].input, { x: 1 });
  assert.equal(body.messages[2].content[0].is_error, true);
  assert.equal(body.tools[0].input_schema.type, 'object');
  assert.equal(body.thinking.type, 'adaptive');
  assert.equal(body.sessionId, undefined);
  assert.equal(anthropic().request({ model: 'x', messages: [], tools: [] }).body.tools, undefined);
  assert.throws(() => anthropic().request({ model: 'x', messages: [{ role: 'developer', content: [] }] }), /Unsupported/);
});

test('streams public reasoning, text and client tool; usage is separated', () => {
  const codec = anthropic();
  start(codec);
  block(codec, 0, { type: 'thinking', thinking: '' });
  assert.deepEqual(delta(codec, 0, { type: 'thinking_delta', thinking: 'summary' }), [{ type: 'reasoning', text: 'summary' }]);
  assert.deepEqual(delta(codec, 0, { type: 'signature_delta', signature: 'opaque' }), []);
  stop(codec, 0);
  block(codec, 1, { type: 'text', text: '' });
  assert.deepEqual(delta(codec, 1, { type: 'text_delta', text: 'hello' }), [{ type: 'text', text: 'hello' }]);
  stop(codec, 1);
  block(codec, 2, { type: 'tool_use', id: 'c', name: 'find', input: {} });
  delta(codec, 2, { type: 'input_json_delta', partial_json: '{"x":' });
  delta(codec, 2, { type: 'input_json_delta', partial_json: '1}' });
  assert.deepEqual(stop(codec, 2), [{ type: 'tool.call', id: 'c', name: 'find', arguments: '{"x":1}' }]);
  codec.decode(frame('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } }));
  assert.deepEqual(codec.decode(frame('message_stop')), [
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 3 } },
    { type: 'done', reason: 'stop' },
  ]);
  assert.deepEqual(codec.end(), []);
});

test('server tools are display only', () => {
  const codec = anthropic();
  start(codec);
  block(codec, 0, { type: 'server_tool_use', id: 's', name: 'web_search', input: {} });
  delta(codec, 0, { type: 'input_json_delta', partial_json: '{"query":"abc"}' });
  assert.deepEqual(stop(codec, 0), [{ type: 'tool.start', id: 's', name: 'web_search', input: { query: 'abc' } }]);
  block(codec, 1, { type: 'web_search_tool_result', tool_use_id: 's', content: { type: 'web_search_tool_result_error' } });
  assert.deepEqual(stop(codec, 1), [{ type: 'tool.result', id: 's', output: { type: 'web_search_tool_result_error' }, isError: true }]);
});

test('requires message_stop and rejects errors and pause without sensitive details', () => {
  const codec = anthropic();
  start(codec);
  assert.throws(() => codec.end(), /invalid/);
  assert.throws(() => codec.decode(frame('message_delta', { delta: { stop_reason: 'pause_turn' } })), /pause_turn/);
  assert.throws(() => codec.decode(frame('error', { error: { message: 'secret' } })), e => !e.message.includes('secret'));
  assert.throws(() => codec.decode(frame('message_stop')), /invalid/);
});
