import { randomUUID } from 'node:crypto'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.length > 0
const fail = () => { throw new Error('Invalid or unsupported agent protocol response') }
const unsupported = () => { throw new Error('Unsupported agent request option or content') }

function parse(frame) {
  if (!frame || typeof frame.data !== 'string') return fail()
  let value
  try { value = JSON.parse(frame.data) } catch { return fail() }
  if (!record(value)) return fail()
  return value
}

function argumentsObject(raw) {
  let value
  try { value = JSON.parse(raw || '{}') } catch { return fail() }
  if (!record(value)) return fail()
  return value
}

function partsFor(content, protocol) {
  if (!Array.isArray(content)) return unsupported()
  return content.map(block => {
    if (block?.type === 'text' && typeof block.text === 'string') {
      return protocol === 'a2a' ? { kind: 'text', text: block.text } : { type: 'text', text: block.text }
    }
    if (block?.type === 'image' && nonempty(block.mimeType) && nonempty(block.data)) {
      return protocol === 'a2a'
        ? { kind: 'file', file: { mimeType: block.mimeType, bytes: block.data } }
        : { type: 'image', source: { type: 'data', mimeType: block.mimeType, value: block.data } }
    }
    return unsupported()
  })
}

function agMessage(message) {
  if (!record(message) || !['user', 'assistant', 'system', 'tool', 'developer'].includes(message.role)
    || !Array.isArray(message.content)) return unsupported()
  const id = message.id ?? randomUUID()
  const calls = message.content.filter(block => block?.type === 'tool-call')
  const other = message.content.filter(block => block?.type !== 'tool-call')
  if (calls.length && message.role !== 'assistant') return unsupported()
  const parts = partsFor(other, 'ag-ui')
  const textOnly = parts.every(part => part.type === 'text')
  if (!textOnly && message.role !== 'user') return unsupported()
  const result = { id, role: message.role, content: textOnly ? parts.map(part => part.text).join('') : parts }
  if (calls.length) result.toolCalls = calls.map(call => {
    if (!nonempty(call.id) || !nonempty(call.name) || typeof call.arguments !== 'string') return unsupported()
    try { JSON.parse(call.arguments) } catch { return unsupported() }
    return { id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }
  })
  if (message.role === 'tool') {
    if (!nonempty(message.toolCallId)) return unsupported()
    result.toolCallId = message.toolCallId
    if (message.isError === true) result.error = 'Tool execution failed'
  }
  return result
}

/** A fresh AG-UI codec per HTTP stream. Model options use application-defined forwardedProps. */
export function agUI(route) {
  let input, finished = false
  const calls = new Map()
  const names = new Set()
  const chunks = new Map()
  const getCall = id => {
    if (!nonempty(id) || !calls.has(id)) return fail()
    return calls.get(id)
  }
  function start(id, name) {
    if (!nonempty(id) || !nonempty(name) || calls.has(id)) return fail()
    const call = { id, name, args: '', ended: false, result: false }
    calls.set(id, call)
    return call
  }
  function finishCalls(pendingIds) {
    const events = []
    for (const call of calls.values()) {
      if (call.result) continue
      if (call.chunk) call.ended = true
      if (!call.ended || !names.has(call.name)) return fail()
      argumentsObject(call.args)
      events.push({ type: 'tool.call', id: call.id, name: call.name, arguments: call.args || '{}' })
    }
    if (pendingIds !== undefined && (!Array.isArray(pendingIds) || pendingIds.length !== events.length
      || pendingIds.some((id, index) => id !== events[index].id))) return fail()
    return events
  }
  return {
    request(value) {
      if (input || !record(value) || !nonempty(value.sessionId) || !nonempty(value.runId)
        || !Array.isArray(value.messages) || !Array.isArray(value.tools)) return unsupported()
      input = value
      for (const tool of value.tools) {
        if (!nonempty(tool?.name) || names.has(tool.name) || !record(tool.parameters)) return unsupported()
        names.add(tool.name)
      }
      const forwardedProps = {}
      for (const key of ['model', 'reasoningEffort', 'maxTokens', 'temperature', 'stop']) {
        if (value[key] !== undefined) forwardedProps[key] = value[key]
      }
      return { body: {
        threadId: value.remoteSessionId ?? (route?.delivery === 'direct' ? randomUUID() : value.sessionId), runId: value.runId,
        state: {}, messages: value.messages.map(agMessage),
        tools: value.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
        context: [], forwardedProps,
      } }
    },
    decode(frame) {
      if (!input || finished) return fail()
      const e = parse(frame)
      if (!nonempty(e.type)) return fail()
      if (e.type === 'RUN_ERROR') throw new Error('Remote agent run failed')
      if (e.type.startsWith('SUBAGENT_') || nonempty(e.subagentRunId)) {
        return [{ type: 'subagent', data: e }]
      }
      switch (e.type) {
        case 'RUN_STARTED':
          if (e.runId !== input.runId || !nonempty(e.threadId)) return fail()
          return [{ type: 'session', id: e.threadId }]
        case 'RUN_FINISHED': {
          if (e.runId !== input.runId || (e.outcome && e.outcome.type !== 'success')) return fail()
          const events = finishCalls(e.outcome?.pendingToolCallIds)
          finished = true
          return [...events, { type: 'done', reason: 'stop' }]
        }
        case 'TEXT_MESSAGE_CONTENT':
          if (typeof e.delta !== 'string') return fail()
          return e.delta ? [{ type: 'text', text: e.delta }] : []
        case 'REASONING_MESSAGE_CONTENT':
        case 'THINKING_TEXT_MESSAGE_CONTENT':
          if (typeof e.delta !== 'string') return fail()
          return e.delta ? [{ type: 'reasoning', text: e.delta }] : []
        case 'TEXT_MESSAGE_CHUNK':
        case 'REASONING_MESSAGE_CHUNK': {
          if (e.delta !== undefined && typeof e.delta !== 'string') return fail()
          const type = e.type === 'TEXT_MESSAGE_CHUNK' ? 'text' : 'reasoning'
          return e.delta ? [{ type, text: e.delta }] : []
        }
        case 'TOOL_CALL_START': start(e.toolCallId, e.toolCallName); return []
        case 'TOOL_CALL_ARGS': {
          const call = getCall(e.toolCallId)
          if (call.ended || typeof e.delta !== 'string') return fail()
          call.args += e.delta
          return []
        }
        case 'TOOL_CALL_END': {
          const call = getCall(e.toolCallId)
          if (call.ended) return fail()
          argumentsObject(call.args)
          call.ended = true
          return []
        }
        case 'TOOL_CALL_CHUNK': {
          const id = e.toolCallId ?? chunks.get('current')
          if (!nonempty(id) || (e.delta !== undefined && typeof e.delta !== 'string')) return fail()
          if (!calls.has(id)) start(id, e.toolCallName)
          const call = getCall(id)
          if (call.ended) return fail()
          call.chunk = true
          call.args += e.delta ?? ''
          chunks.set('current', id)
          return []
        }
        case 'TOOL_CALL_RESULT': {
          const call = getCall(e.toolCallId)
          if (call.result || !Object.hasOwn(e, 'content')) return fail()
          const value = argumentsObject(call.args)
          call.result = true
          return [{ type: 'tool.start', id: call.id, name: call.name, input: value },
            { type: 'tool.result', id: call.id, name: call.name, output: e.content, ...(e.isError === true ? { isError: true } : {}) }]
        }
        case 'STATE_SNAPSHOT': return [{ type: 'state', data: e.snapshot }]
        case 'STATE_DELTA': return [{ type: 'state', data: { delta: e.delta } }]
        case 'ACTIVITY_SNAPSHOT': return [{ type: 'progress', title: e.activityType, data: e.content }]
        case 'ACTIVITY_DELTA': return [{ type: 'progress', title: e.activityType, data: e.patch }]
        case 'CUSTOM': return [{ type: 'extension', name: nonempty(e.name) ? e.name : e.type, data: e }]
        case 'RAW': return [{ type: 'extension', name: e.type, data: e }]
        case 'TEXT_MESSAGE_START': case 'TEXT_MESSAGE_END':
        case 'REASONING_START': case 'REASONING_END': case 'REASONING_MESSAGE_START': case 'REASONING_MESSAGE_END':
        case 'STEP_STARTED': case 'STEP_FINISHED': return []
        default: return [{ type: 'extension', name: e.type, data: e }]
      }
    },
    end() { return finished ? [] : fail() },
  }
}

/** A2A 0.3 JSON-RPC message/stream. The remote agent owns conversation context and tools. */
export function a2a(route) {
  let input, contextId, taskId, finished = false
  const messages = new Set()
  const artifacts = new Set()
  function context(id) {
    if (!nonempty(id) || (contextId && contextId !== id)) return fail()
    if (contextId) return []
    contextId = id
    return [{ type: 'session', id }]
  }
  function task(id) {
    if (!nonempty(id) || (taskId && taskId !== id)) return fail()
    taskId = id
  }
  function message(value) {
    if (!record(value) || value.kind !== 'message' || value.role !== 'agent' || !Array.isArray(value.parts)) return fail()
    if (nonempty(value.messageId)) {
      if (messages.has(value.messageId)) return []
      messages.add(value.messageId)
    }
    const events = []
    for (const part of value.parts) {
      if (!record(part)) return fail()
      if (part.kind === 'text' && typeof part.text === 'string') {
        if (part.text) events.push({ type: 'text', text: part.text })
      } else if (part.kind === 'data' || part.kind === 'file') {
        events.push({ type: 'artifact', data: part })
      } else return fail()
    }
    return events
  }
  function artifact(value, update) {
    if (!record(value) || !nonempty(value.artifactId) || !Array.isArray(value.parts)) return fail()
    if (!update && artifacts.has(value.artifactId)) return []
    artifacts.add(value.artifactId)
    return [{ type: 'artifact', ...(nonempty(value.name) ? { title: value.name } : {}),
      data: update ? { ...value, append: update.append === true, lastChunk: update.lastChunk === true } : value }]
  }
  function status(value, final) {
    if (!record(value) || !nonempty(value.state)) return fail()
    if (['failed', 'canceled', 'rejected', 'auth-required', 'input-required'].includes(value.state)) {
      throw new Error('Remote agent task failed or requires unsupported interaction')
    }
    if (!['submitted', 'working', 'completed'].includes(value.state)) return fail()
    const events = value.message ? message(value.message) : []
    if (value.state === 'completed' && final) {
      finished = true
      events.push({ type: 'done', reason: 'stop' })
    } else if (final) return fail()
    else events.push({ type: 'progress', data: value })
    return events
  }
  return {
    request(value) {
      if (input || !record(value) || !nonempty(value.sessionId) || !nonempty(value.runId)
        || !Array.isArray(value.messages) || !Array.isArray(value.tools)) return unsupported()
      if (value.tools.length || ['model', 'reasoningEffort', 'maxTokens', 'temperature', 'stop']
        .some(key => value[key] !== undefined)) return unsupported()
      const latest = value.messages.findLast(item => item?.role === 'user')
      if (!latest || (route?.delivery === 'direct' && value.messages.length !== 1)) return unsupported()
      const parts = partsFor(latest.content, 'a2a')
      if (!parts.length) return unsupported()
      if (value.remoteSessionId !== undefined && !nonempty(value.remoteSessionId)) return unsupported()
      input = value
      contextId = value.remoteSessionId
      return { body: { jsonrpc: '2.0', id: value.runId, method: 'message/stream', params: {
        message: { kind: 'message', role: 'user', messageId: latest.id ?? randomUUID(),
          ...(contextId ? { contextId } : {}), parts },
      } } }
    },
    decode(frame) {
      if (!input || finished) return fail()
      const envelope = parse(frame)
      if (envelope.jsonrpc !== '2.0' || envelope.id !== input.runId) return fail()
      if (Object.hasOwn(envelope, 'error')) throw new Error('Remote agent RPC failed')
      const value = envelope.result
      if (!record(value) || !nonempty(value.kind)) return fail()
      const events = []
      if (value.kind === 'message') {
        events.push(...context(value.contextId), ...message(value))
        finished = true
        events.push({ type: 'done', reason: 'stop' })
      } else if (value.kind === 'task') {
        events.push(...context(value.contextId))
        task(value.id)
        if (value.artifacts !== undefined && !Array.isArray(value.artifacts)) return fail()
        for (const item of value.artifacts ?? []) events.push(...artifact(item))
        events.push(...status(value.status, value.status?.state === 'completed'))
      } else if (value.kind === 'status-update') {
        events.push(...context(value.contextId))
        task(value.taskId)
        if (typeof value.final !== 'boolean') return fail()
        events.push(...status(value.status, value.final))
      } else if (value.kind === 'artifact-update') {
        events.push(...context(value.contextId))
        task(value.taskId)
        events.push(...artifact(value.artifact, value))
      } else events.push({ type: 'extension', name: value.kind, data: value })
      return events
    },
    end() { return finished ? [] : fail() },
  }
}
