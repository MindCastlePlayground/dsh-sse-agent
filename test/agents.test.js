import test from 'node:test'
import assert from 'node:assert/strict'
import { agUI, a2a } from '../lib/agents.js'

const input = () => ({ sessionId: 'local', runId: 'run', messages: [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }] },
], tools: [] })
const frame = value => ({ event: 'message', data: JSON.stringify(value) })
const ag = (codec, type, fields = {}) => codec.decode(frame({ type, ...fields }))
const rpc = (codec, result) => codec.decode(frame({ jsonrpc: '2.0', id: 'run', result }))

test('AG-UI sends conversation, tools and model options and streams text and reasoning', () => {
  const codec = agUI()
  const req = codec.request({ ...input(), remoteSessionId: 'remote', model: 'm', temperature: 0,
    messages: [...input().messages, { id: 'a', role: 'assistant', content: [
      { type: 'tool-call', id: 'c', name: 'read', arguments: '{"path":"x"}' },
    ] }, { id: 't', role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: 'ok' }] }],
    tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] }).body
  assert.equal(req.threadId, 'remote')
  assert.deepEqual(req.forwardedProps, { model: 'm', temperature: 0 })
  assert.equal(req.messages[1].toolCalls[0].function.name, 'read')
  assert.equal(req.messages[2].toolCallId, 'c')
  assert.deepEqual(ag(codec, 'RUN_STARTED', { runId: 'run', threadId: 'remote' }), [{ type: 'session', id: 'remote' }])
  assert.deepEqual(ag(codec, 'TEXT_MESSAGE_CONTENT', { delta: 'Hi' }), [{ type: 'text', text: 'Hi' }])
  assert.deepEqual(ag(codec, 'REASONING_MESSAGE_CONTENT', { delta: 'R' }), [{ type: 'reasoning', text: 'R' }])
  assert.deepEqual(ag(codec, 'RUN_FINISHED', { runId: 'run' }), [{ type: 'done', reason: 'stop' }])
  assert.deepEqual(codec.end(), [])
})

test('AG-UI waits for remote results before selecting client calls', () => {
  const codec = agUI()
  codec.request({ ...input(), tools: [{ name: 'read', description: '', parameters: {} }] })
  for (const id of ['remote', 'client']) {
    assert.deepEqual(ag(codec, 'TOOL_CALL_START', { toolCallId: id, toolCallName: 'read' }), [])
    ag(codec, 'TOOL_CALL_ARGS', { toolCallId: id, delta: '{"x":1}' })
    ag(codec, 'TOOL_CALL_END', { toolCallId: id })
  }
  assert.deepEqual(ag(codec, 'TOOL_CALL_RESULT', { toolCallId: 'remote', content: 'answer' }), [
    { type: 'tool.start', id: 'remote', name: 'read', input: { x: 1 } },
    { type: 'tool.result', id: 'remote', name: 'read', output: 'answer' },
  ])
  assert.deepEqual(ag(codec, 'RUN_FINISHED', { runId: 'run' }), [
    { type: 'tool.call', id: 'client', name: 'read', arguments: '{"x":1}' }, { type: 'done', reason: 'stop' },
  ])
})

test('AG-UI rejects unknown pending tools, malformed data, interrupted and truncated runs', () => {
  const codec = agUI()
  codec.request(input())
  ag(codec, 'TOOL_CALL_START', { toolCallId: 'x', toolCallName: 'unlisted' })
  ag(codec, 'TOOL_CALL_END', { toolCallId: 'x' })
  assert.throws(() => ag(codec, 'RUN_FINISHED', { runId: 'run' }))
  assert.throws(() => codec.end())
  assert.throws(() => codec.decode({ data: 'secret invalid json' }), error => !error.message.includes('secret'))
  assert.throws(() => ag(codec, 'RUN_ERROR', { message: 'secret' }), error => !error.message.includes('secret'))
  assert.throws(() => ag(codec, 'RUN_FINISHED', { runId: 'run', outcome: { type: 'interrupt' } }))
})

test('AG-UI passes extension, state and subagent events without executing child tools', () => {
  const codec = agUI()
  codec.request(input())
  assert.deepEqual(ag(codec, 'STATE_SNAPSHOT', { snapshot: { n: 1 } }), [{ type: 'state', data: { n: 1 } }])
  const child = { type: 'TOOL_CALL_START', subagentRunId: 'child', toolCallId: 'c', toolCallName: 'read' }
  assert.deepEqual(codec.decode(frame(child)), [{ type: 'subagent', data: child }])
  assert.deepEqual(ag(codec, 'FUTURE_EVENT', { x: 1 }), [{ type: 'extension', name: 'FUTURE_EVENT', data: { type: 'FUTURE_EVENT', x: 1 } }])
})

test('AG-UI handles tool chunks and multimodal user input', () => {
  const codec = agUI()
  const req = codec.request({ ...input(), messages: [{ role: 'user', content: [
    { type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: 'YWJj' },
  ] }], tools: [{ name: 'read', parameters: {} }] }).body
  assert.deepEqual(req.messages[0].content[1], { type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'YWJj' } })
  ag(codec, 'TOOL_CALL_CHUNK', { toolCallId: 'c', toolCallName: 'read', delta: '{' })
  ag(codec, 'TOOL_CALL_CHUNK', { delta: '}' })
  assert.equal(ag(codec, 'RUN_FINISHED', { runId: 'run' })[0].arguments, '{}')
})

test('A2A sends latest user parts and context, even with trailing non-user context', () => {
  const codec = a2a()
  const req = codec.request({ ...input(), remoteSessionId: 'ctx', messages: [
    ...input().messages, { role: 'developer', content: [{ type: 'text', text: 'internal' }] },
  ] }).body
  assert.equal(req.method, 'message/stream')
  assert.deepEqual(req.params.message, { kind: 'message', role: 'user', messageId: 'u1', contextId: 'ctx',
    parts: [{ kind: 'text', text: 'Hello' }] })
})

test('A2A streams task status, artifacts and completion with a server context', () => {
  const codec = a2a()
  const req = codec.request({ ...input(), messages: [{ role: 'user', content: [
    { type: 'image', mimeType: 'image/png', data: 'YWJj' },
  ] }] }).body
  assert.equal(Object.hasOwn(req.params.message, 'contextId'), false)
  assert.deepEqual(req.params.message.parts[0], { kind: 'file', file: { mimeType: 'image/png', bytes: 'YWJj' } })
  const initial = rpc(codec, { kind: 'task', id: 'task', contextId: 'ctx', status: { state: 'working' } })
  assert.deepEqual(initial[0], { type: 'session', id: 'ctx' })
  const artifact = { artifactId: 'a', name: 'Report', parts: [{ kind: 'text', text: 'result' }] }
  assert.deepEqual(rpc(codec, { kind: 'artifact-update', taskId: 'task', contextId: 'ctx', artifact, append: true }), [
    { type: 'artifact', title: 'Report', data: { ...artifact, append: true, lastChunk: false } },
  ])
  assert.deepEqual(rpc(codec, { kind: 'status-update', taskId: 'task', contextId: 'ctx', final: true,
    status: { state: 'completed', message: { kind: 'message', role: 'agent', messageId: 'm', parts: [{ kind: 'text', text: 'done' }] } } }), [
    { type: 'text', text: 'done' }, { type: 'done', reason: 'stop' },
  ])
  assert.deepEqual(codec.end(), [])
})

test('A2A direct message, unsupported options, failed tasks and RPC errors', () => {
  assert.throws(() => a2a().request({ ...input(), tools: [{ name: 'read' }] }))
  assert.throws(() => a2a().request({ ...input(), temperature: 0 }))
  const codec = a2a()
  codec.request(input())
  assert.throws(() => codec.decode(frame({ jsonrpc: '2.0', id: 'run', error: { message: 'secret' } })), error => !error.message.includes('secret'))
  assert.throws(() => rpc(codec, { kind: 'task', id: 't', contextId: 'ctx', status: { state: 'input-required' } }))
  assert.throws(() => codec.end())
  const direct = a2a()
  direct.request(input())
  assert.deepEqual(rpc(direct, { kind: 'message', role: 'agent', messageId: 'a', contextId: 'ctx', parts: [{ kind: 'text', text: 'Hi' }] }), [
    { type: 'session', id: 'ctx' }, { type: 'text', text: 'Hi' }, { type: 'done', reason: 'stop' },
  ])
})
