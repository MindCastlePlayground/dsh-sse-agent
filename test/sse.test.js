import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE } from '../lib/sse.js';

const encoder = new TextEncoder();
function stream(chunks, cancel = () => {}) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      controller.close();
    },
    cancel,
  });
}
async function collect(body, options) {
  const result = [];
  for await (const frame of parseSSE(body, options)) result.push(frame);
  return result;
}

test('UTF-8, BOM and all line endings across byte boundaries', async () => {
  const bytes = encoder.encode('\uFEFF: ping\r\nid: 42\r\nevent: delta\r\ndata: 你好🙂\r\ndata: second\r\n\r\ndata:\r\rdata: end\n\n');
  assert.deepEqual(await collect(stream(Array.from(bytes, b => Uint8Array.of(b)))), [
    { event: 'delta', data: '你好🙂\nsecond', id: '42' },
    { event: 'message', data: '', id: '42' },
    { event: 'message', data: 'end', id: '42' },
  ]);
});

test('fields, invalid IDs and retry, empty frames and incomplete EOF', async () => {
  assert.deepEqual(await collect(stream([
    ': heartbeat\nunknown: x\n\nid: first\n\n',
    'id: bad\0id\nretry: 123\nevent: custom\ndata\ndata:  spaced\n\n',
    'id:\nretry: nope\nevent:\ndata: next\n\ndata: incomplete\n',
  ])), [
    { event: 'custom', data: '\n spaced', id: 'first', retry: 123 },
    { event: 'message', data: 'next', id: '' },
  ]);
  assert.deepEqual(await collect(stream(['data: incomplete'])), []);
});

test('limit applies across chunks and resets between frames', async () => {
  await assert.rejects(collect(stream(['data: ', '123456789']), { maxEventBytes: 10 }), RangeError);
  assert.equal((await collect(stream(['data: a\n\ndata: b\n\n']), { maxEventBytes: 9 })).length, 2);
  await assert.rejects(collect(stream([]), { maxEventBytes: 0 }), RangeError);
});

test('early return cancels and releases reader', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('data: first\n\n')); },
    cancel() { cancelled = true; },
  });
  for await (const frame of parseSSE(body)) {
    assert.equal(frame.data, 'first');
    break;
  }
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('abort interrupts pending read and releases reader', async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const controller = new AbortController();
  const pending = collect(body, { signal: controller.signal });
  controller.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('read errors propagate and release reader', async () => {
  const body = new ReadableStream({ start(controller) { controller.error(new Error('broken')); } });
  await assert.rejects(collect(body), /broken/);
  assert.equal(body.locked, false);
});
