import test from 'node:test';
import assert from 'node:assert/strict';
import { openaiChat, openaiResponses } from '../lib/openai.js';

const frame = data => ({ event: 'message', data: JSON.stringify(data) });
const chat = (delta, finish_reason = null) => frame({ choices: [{ index: 0, delta, finish_reason }] });
const response = (type, extra = {}) => frame({ type, ...extra });

test('requests map history, tools, image and options', () => {
  const input = {
    model: 'model', reasoningEffort: 'high', maxTokens: 128, temperature: 0.5,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system' }] },
      { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'YWJj' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{"x":1}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
    ],
    tools: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object' } }],
  };
  const c = openaiChat().request({ ...input, stop: ['end'] }).body;
  assert.equal(c.messages[1].content[0].image_url.url, 'data:image/png;base64,YWJj');
  assert.equal(c.messages[2].tool_calls[0].function.arguments, '{"x":1}');
  assert.equal(c.messages[3].tool_call_id, 'c1');
  assert.equal(c.tools[0].function.name, 'lookup');
  assert.equal(c.max_completion_tokens, 128);
  const r = openaiResponses().request(input).body;
  assert.equal(r.input[1].content[0].type, 'input_image');
  assert.equal(r.input[2].type, 'function_call');
  assert.equal(r.input[3].type, 'function_call_output');
  assert.equal(r.tools[0].type, 'function');
  assert.equal(r.reasoning.effort, 'high');
  assert.throws(() => openaiResponses().request({ ...input, stop: ['end'] }), /Unsupported/);
});

test('chat interleaves tool calls and waits for trailing usage and DONE', () => {
  const codec = openaiChat();
  assert.deepEqual(codec.decode(chat({ reasoning_content: 'think', content: 'hi' })), [
    { type: 'text', text: 'hi' }, { type: 'reasoning', text: 'think' },
  ]);
  assert.deepEqual(codec.decode(chat({ tool_calls: [
    { index: 1, id: 'b', type: 'function', function: { name: 'second', arguments: '{"b":' } },
    { index: 0, id: 'a', type: 'function', function: { name: 'first', arguments: '{' } },
  ] })), []);
  codec.decode(chat({ tool_calls: [
    { index: 0, function: { arguments: '}' } },
    { index: 1, function: { arguments: '2}' } },
  ] }));
  assert.deepEqual(codec.decode(chat({}, 'tool_calls')), [
    { type: 'tool.call', id: 'a', name: 'first', arguments: '{}' },
    { type: 'tool.call', id: 'b', name: 'second', arguments: '{"b":2}' },
  ]);
  assert.deepEqual(codec.decode(frame({ choices: [], usage: {
    prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 },
  } })), [{ type: 'usage', usage: { inputTokens: 6, outputTokens: 5, cacheReadTokens: 4, reasoningTokens: 2, totalTokens: 15 } }]);
  assert.deepEqual(codec.decode({ data: '[DONE]' }), [{ type: 'done', reason: 'stop' }]);
  assert.deepEqual(codec.end(), []);
});

test('responses streams deltas, emits calls once and keeps hosted tools as extensions', () => {
  const codec = openaiResponses();
  assert.deepEqual(codec.decode(response('response.reasoning_summary_text.delta', { delta: 'think' })), [{ type: 'reasoning', text: 'think' }]);
  assert.deepEqual(codec.decode(response('response.output_text.delta', { delta: 'hello' })), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(codec.decode(response('response.output_text.done', { text: 'hello' })), []);
  const item = { type: 'function_call', call_id: 'c', name: 'lookup', arguments: '' };
  codec.decode(response('response.output_item.added', { output_index: 1, item }));
  codec.decode(response('response.function_call_arguments.delta', { output_index: 1, delta: '{"x":' }));
  codec.decode(response('response.function_call_arguments.delta', { output_index: 1, delta: '1}' }));
  assert.deepEqual(codec.decode(response('response.function_call_arguments.done', { output_index: 1, arguments: '{"x":1}' })), [
    { type: 'tool.call', id: 'c', name: 'lookup', arguments: '{"x":1}' },
  ]);
  assert.deepEqual(codec.decode(response('response.output_item.done', { output_index: 1, item: { ...item, arguments: '{"x":1}' } })), []);
  const hosted = { type: 'response.web_search_call.completed', item_id: 'hosted' };
  assert.deepEqual(codec.decode(frame(hosted)), [{ type: 'extension', name: hosted.type, data: hosted }]);
  assert.deepEqual(codec.decode(response('response.completed', { response: { usage: {
    input_tokens: 12, output_tokens: 4, input_tokens_details: { cached_tokens: 3 },
  } } })), [
    { type: 'usage', usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 3 } },
    { type: 'done', reason: 'stop' },
  ]);
  assert.deepEqual(codec.end(), []);
});

test('truncation, malformed data and errors fail without exposing upstream details', () => {
  assert.throws(() => openaiChat().end(), /invalid/);
  assert.throws(() => openaiResponses().end(), /invalid/);
  assert.throws(() => openaiChat().decode({ data: '[DONE]' }), /invalid/);
  assert.throws(() => openaiChat().decode(frame({ error: { message: 'secret' } })), e => !e.message.includes('secret'));
  assert.throws(() => openaiResponses().decode(response('response.failed', { error: { message: 'secret' } })), e => !e.message.includes('secret'));
  const c = openaiChat();
  c.decode(chat({ tool_calls: [{ index: 0, id: 'x', function: { name: 'f', arguments: '{' } }] }));
  assert.throws(() => c.decode(chat({}, 'tool_calls')), /invalid/);
  const truncated = openaiChat();
  truncated.decode(chat({}, 'length'));
  assert.deepEqual(truncated.end(), [{ type: 'done', reason: 'max-tokens' }]);
  assert.deepEqual(openaiResponses().decode(response('response.incomplete', {
    response: { incomplete_details: { reason: 'max_output_tokens' } },
  })), [{ type: 'done', reason: 'max-tokens' }]);
});
