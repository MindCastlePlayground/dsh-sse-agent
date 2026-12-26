const fail = () => { throw new Error('Anthropic stream or request is invalid'); };
const unsupported = () => { throw new Error('Unsupported Anthropic request option'); };
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const str = x => typeof x === 'string';
const integer = x => Number.isSafeInteger(x) && x >= 0;
function parseJSON(s) {
  try {
    const v = JSON.parse(s);
    if (!obj(v)) fail();
    return v;
  } catch { fail(); }
}
function request(input) {
  if (!obj(input) || !str(input.model) || !Array.isArray(input.messages)) fail();
  const options = new Set(['model', 'messages', 'tools', 'reasoningEffort', 'maxTokens', 'temperature', 'stop',
    'sessionId', 'runId', 'remoteSessionId']);
  if (Object.keys(input).some(k => input[k] != null && !options.has(k))) unsupported();
  const max = input.maxTokens ?? 4096;
  if (!integer(max) || max === 0) fail();
  const body = { model: input.model, max_tokens: max, stream: true, messages: [] };
  if (input.reasoningEffort != null) {
    if (!['low', 'medium', 'high', 'max'].includes(input.reasoningEffort)) unsupported();
    body.output_config = { effort: input.reasoningEffort };
    body.thinking = { type: 'adaptive' };
  }
  if (input.temperature != null) {
    if (!Number.isFinite(input.temperature)) fail();
    body.temperature = input.temperature;
  }
  if (input.stop != null) {
    const stop = str(input.stop) ? [input.stop] : input.stop;
    if (!Array.isArray(stop) || !stop.every(str)) fail();
    body.stop_sequences = stop;
  }
  for (const m of input.messages) {
    if (!obj(m) || !Array.isArray(m.content)) fail();
    if (!['system', 'user', 'assistant', 'tool'].includes(m.role)) unsupported();
    if (m.role === 'tool') {
      if (!str(m.toolCallId) || !m.toolCallId || !m.content.every(c => c?.type === 'text' && str(c.text))) unsupported();
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content.map(c => c.text).join('\n') };
      if (m.isError != null) {
        if (typeof m.isError !== 'boolean') fail();
        block.is_error = m.isError;
      }
      body.messages.push({ role: 'user', content: [block] });
      continue;
    }
    const content = m.content.map(c => {
      if (c?.type === 'text' && str(c.text)) return { type: 'text', text: c.text };
      if (c?.type === 'image' && str(c.mimeType) && str(c.data)) {
        if (m.role !== 'user') unsupported();
        return { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } };
      }
      if (c?.type === 'tool-call') {
        if (m.role !== 'assistant' || !str(c.id) || !c.id || !str(c.name) || !c.name || !str(c.arguments)) fail();
        return { type: 'tool_use', id: c.id, name: c.name, input: parseJSON(c.arguments) };
      }
      unsupported();
    });
    if (m.role === 'system') {
      (body.system ??= []).push(...content);
    } else body.messages.push({ role: m.role, content });
  }
  if (input.tools != null) {
    if (!Array.isArray(input.tools)) fail();
    if (input.tools.length) body.tools = input.tools.map(t => {
      if (!obj(t) || !str(t.name) || !str(t.description) || !obj(t.parameters)) fail();
      return { name: t.name, description: t.description, input_schema: t.parameters };
    });
  }
  return { headers: { 'anthropic-version': '2023-06-01' }, body };
}
export function anthropic() {
  const blocks = new Map();
  let started = false;
  let stopped = false;
  let reason;
  let counts = {};
  const readUsage = u => {
    if (!obj(u)) fail();
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      if (u[key] != null) {
        if (!integer(u[key])) fail();
        counts[key] = u[key];
      }
    }
  };
  const usageEvent = () => {
    if (counts.input_tokens == null || counts.output_tokens == null) return [];
    const usage = { inputTokens: counts.input_tokens, outputTokens: counts.output_tokens };
    if (counts.cache_creation_input_tokens != null) usage.cacheWriteTokens = counts.cache_creation_input_tokens;
    if (counts.cache_read_input_tokens != null) usage.cacheReadTokens = counts.cache_read_input_tokens;
    return [{ type: 'usage', usage }];
  };
  const index = p => {
    if (!integer(p.index)) fail();
    return p.index;
  };
  return {
    request,
    decode(frame) {
      if (stopped || !frame || !str(frame.data)) fail();
      const p = parseJSON(frame.data);
      const type = p.type ?? frame.event;
      if (!str(type) || type === 'error' || p.error) fail();
      if (type === 'ping') return [];
      if (type === 'message_start') {
        if (started || !obj(p.message)) fail();
        started = true;
        if (p.message.usage != null) readUsage(p.message.usage);
        return [];
      }
      if (!started) fail();
      if (type === 'content_block_start') {
        const i = index(p);
        const b = p.content_block;
        if (blocks.has(i) || !obj(b) || !str(b.type)) fail();
        blocks.set(i, { block: b, json: '', closed: false });
        if (b.type === 'text' && str(b.text) && b.text) return [{ type: 'text', text: b.text }];
        if (b.type === 'thinking' && str(b.thinking) && b.thinking) return [{ type: 'reasoning', text: b.thinking }];
        if (['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use'].includes(b.type) ||
            (b.type.endsWith('_tool_result') && str(b.tool_use_id))) return [];
        return [{ type: 'extension', name: b.type, data: p }];
      }
      if (type === 'content_block_delta') {
        const b = blocks.get(index(p));
        if (!b || b.closed || !obj(p.delta)) fail();
        const d = p.delta;
        if (d.type === 'text_delta' && b.block.type === 'text' && str(d.text)) return [{ type: 'text', text: d.text }];
        if (d.type === 'thinking_delta' && b.block.type === 'thinking' && str(d.thinking)) return [{ type: 'reasoning', text: d.thinking }];
        if (d.type === 'signature_delta' && b.block.type === 'thinking') return [];
        if (d.type === 'input_json_delta' && ['tool_use', 'server_tool_use'].includes(b.block.type) && str(d.partial_json)) {
          b.json += d.partial_json;
          return [];
        }
        return [{ type: 'extension', name: str(d.type) ? d.type : type, data: p }];
      }
      if (type === 'content_block_stop') {
        const b = blocks.get(index(p));
        if (!b || b.closed) fail();
        b.closed = true;
        const block = b.block;
        if (block.type === 'tool_use' || block.type === 'server_tool_use') {
          if (!str(block.id) || !block.id || !str(block.name) || !block.name) fail();
          const input = b.json ? parseJSON(b.json) : block.input;
          if (!obj(input)) fail();
          if (block.type === 'tool_use') return [{ type: 'tool.call', id: block.id, name: block.name, arguments: JSON.stringify(input) }];
          return [{ type: 'tool.start', id: block.id, name: block.name, input }];
        }
        if (block.type.endsWith('_tool_result') && str(block.tool_use_id)) {
          const result = { type: 'tool.result', id: block.tool_use_id, output: block.content };
          if (obj(block.content) && str(block.content.type) && block.content.type.endsWith('_error')) result.isError = true;
          return [result];
        }
        return [];
      }
      if (type === 'message_delta') {
        if (!obj(p.delta)) fail();
        const r = p.delta.stop_reason;
        if (r != null) {
          if (r === 'pause_turn') throw new Error('Anthropic pause_turn requires continuation');
          if (!['end_turn', 'stop_sequence', 'tool_use', 'max_tokens'].includes(r)) fail();
          reason = r === 'max_tokens' ? 'max-tokens' : 'stop';
        }
        if (p.usage != null) readUsage(p.usage);
        return [];
      }
      if (type === 'message_stop') {
        if (!reason || [...blocks.values()].some(b => !b.closed)) fail();
        stopped = true;
        return [...usageEvent(), { type: 'done', reason }];
      }
      return [{ type: 'extension', name: type, data: p }];
    },
    end() {
      if (!stopped) fail();
      return [];
    },
  };
}
