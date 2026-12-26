const fail = () => { throw new Error('OpenAI stream or request is invalid'); };
const unsupported = () => { throw new Error('Unsupported OpenAI request option'); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const string = x => typeof x === 'string';
const validArgs = x => {
  if (!string(x)) return false;
  try { return object(JSON.parse(x)); } catch { return false; }
};
function parse(frame) {
  if (!frame || !string(frame.data)) fail();
  try {
    const value = JSON.parse(frame.data);
    if (!object(value)) fail();
    return value;
  } catch { fail(); }
}
function usage(u, responses) {
  if (!object(u)) fail();
  const input = responses ? u.input_tokens : u.prompt_tokens;
  const output = responses ? u.output_tokens : u.completion_tokens;
  const details = responses ? u.input_tokens_details : u.prompt_tokens_details;
  const outDetails = responses ? u.output_tokens_details : u.completion_tokens_details;
  const cache = details?.cached_tokens;
  const reasoning = outDetails?.reasoning_tokens;
  const number = n => Number.isSafeInteger(n) && n >= 0;
  if (!number(input) || !number(output) || (cache != null && (!number(cache) || cache > input))
    || (reasoning != null && !number(reasoning)) || (u.total_tokens != null && !number(u.total_tokens))) fail();
  const result = { inputTokens: input - (cache ?? 0), outputTokens: output };
  if (cache != null) result.cacheReadTokens = cache;
  if (reasoning != null) result.reasoningTokens = reasoning;
  if (u.total_tokens != null) result.totalTokens = u.total_tokens;
  return { type: 'usage', usage: result };
}
function request(input, responses) {
  if (!object(input) || !string(input.model) || !Array.isArray(input.messages)) fail();
  const options = new Set(['model', 'messages', 'tools', 'reasoningEffort', 'maxTokens', 'temperature', 'stop',
    'sessionId', 'remoteSessionId', 'runId']);
  if (Object.keys(input).some(key => input[key] != null && !options.has(key))) unsupported();
  const body = { model: input.model, stream: true };
  if (!responses) body.stream_options = { include_usage: true };
  if (input.reasoningEffort != null) {
    if (!string(input.reasoningEffort)) fail();
    if (responses) body.reasoning = { effort: input.reasoningEffort, summary: 'auto' };
    else body.reasoning_effort = input.reasoningEffort;
  }
  if (input.maxTokens != null) {
    if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) fail();
    body[responses ? 'max_output_tokens' : 'max_completion_tokens'] = input.maxTokens;
  }
  if (input.temperature != null) {
    if (!Number.isFinite(input.temperature)) fail();
    body.temperature = input.temperature;
  }
  if (input.stop != null) {
    if (responses) unsupported();
    if (!string(input.stop) && !(Array.isArray(input.stop) && input.stop.every(string))) fail();
    body.stop = input.stop;
  }
  const messages = [];
  for (const m of input.messages) {
    if (!object(m) || !['user', 'assistant', 'system', 'developer', 'tool'].includes(m.role) || !Array.isArray(m.content)) fail();
    if (m.role === 'tool') {
      if (!string(m.toolCallId) || !m.toolCallId || !m.content.every(c => c?.type === 'text' && string(c.text))) unsupported();
      const output = m.content.map(c => c.text).join('\n');
      // Preserve error status in the tool's textual output where the API has no error flag.
      const content = m.isError ? JSON.stringify({ error: output }) : output;
      messages.push(responses
        ? { type: 'function_call_output', call_id: m.toolCallId, output: content }
        : { role: 'tool', tool_call_id: m.toolCallId, content });
      continue;
    }
    const content = [];
    const calls = [];
    for (const c of m.content) {
      if (c?.type === 'text' && string(c.text)) {
        content.push(responses ? { type: 'input_text', text: c.text } : { type: 'text', text: c.text });
      } else if (c?.type === 'image' && string(c.mimeType) && string(c.data)) {
        if (m.role !== 'user') unsupported();
        const url = 'data:' + c.mimeType + ';base64,' + c.data;
        content.push(responses ? { type: 'input_image', image_url: url } : { type: 'image_url', image_url: { url } });
      } else if (c?.type === 'tool-call') {
        if (m.role !== 'assistant' || !string(c.id) || !c.id || !string(c.name) || !c.name || !validArgs(c.arguments)) fail();
        calls.push(responses
          ? { type: 'function_call', call_id: c.id, name: c.name, arguments: c.arguments }
          : { id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } });
      } else unsupported();
    }
    if (responses) {
      if (content.length) messages.push({ role: m.role, content });
      messages.push(...calls);
    } else {
      const message = { role: m.role, content: content.length ? content : null };
      if (calls.length) message.tool_calls = calls;
      if (!content.length && !calls.length) message.content = '';
      messages.push(message);
    }
  }
  body[responses ? 'input' : 'messages'] = messages;
  if (input.tools != null && input.tools.length !== 0) {
    if (!Array.isArray(input.tools)) fail();
    body.tools = input.tools.map(t => {
      if (!object(t) || !string(t.name) || !string(t.description) || !object(t.parameters)) fail();
      const definition = { name: t.name, description: t.description, parameters: t.parameters };
      return responses ? { type: 'function', ...definition, strict: false } : { type: 'function', function: definition };
    });
  }
  return { body };
}
function callEvent(call) {
  if (!string(call.id) || !call.id || !string(call.name) || !call.name || !validArgs(call.args)) fail();
  return { type: 'tool.call', id: call.id, name: call.name, arguments: call.args };
}
export function openaiChat() {
  const calls = new Map();
  let reason;
  let done = false;
  const finish = () => {
    if (done) return [];
    if (!reason) fail();
    done = true;
    return [{ type: 'done', reason }];
  };
  return {
    request: input => request(input, false),
    decode(frame) {
      if (done) fail();
      if (frame?.event === 'error') fail();
      if (frame?.data === '[DONE]') return finish();
      const p = parse(frame);
      if (p.error || frame.event === 'error') fail();
      const events = [];
      if (p.usage != null) events.push(usage(p.usage, false));
      if (!Array.isArray(p.choices) && string(p.type)) {
        if (p.type === 'error') fail();
        return [...events, { type: 'extension', name: p.type, data: p }];
      }
      if (!Array.isArray(p.choices)) fail();
      for (const choice of p.choices) {
        if (choice.index != null && choice.index !== 0) fail();
        if (reason) fail();
        const d = choice.delta ?? {};
        if (string(d.content) && d.content) events.push({ type: 'text', text: d.content });
        const reasoning = d.reasoning_content ?? d.reasoning;
        if (string(reasoning) && reasoning) events.push({ type: 'reasoning', text: reasoning });
        const known = new Set(['role', 'content', 'reasoning_content', 'reasoning', 'tool_calls', 'function_call']);
        if (Object.keys(d).some(key => !known.has(key) && d[key] != null)) {
          events.push({ type: 'extension', name: 'chat.delta', data: p });
        }
        if (d.function_call != null) fail();
        if (d.tool_calls != null) {
          if (!Array.isArray(d.tool_calls)) fail();
          for (const t of d.tool_calls) {
            if (!Number.isSafeInteger(t.index) || t.index < 0 || (t.type != null && t.type !== 'function')) fail();
            const c = calls.get(t.index) ?? { id: '', name: '', args: '' };
            if (t.id != null) { if (!string(t.id)) fail(); c.id += t.id; }
            if (t.function?.name != null) { if (!string(t.function.name)) fail(); c.name += t.function.name; }
            if (t.function?.arguments != null) { if (!string(t.function.arguments)) fail(); c.args += t.function.arguments; }
            calls.set(t.index, c);
          }
        }
        if (choice.finish_reason != null) {
          if (!['stop', 'tool_calls', 'length'].includes(choice.finish_reason)) fail();
          reason = choice.finish_reason === 'length' ? 'max-tokens' : 'stop';
          if (choice.finish_reason === 'tool_calls' && !calls.size) fail();
          if (calls.size) {
            if (choice.finish_reason !== 'tool_calls') fail();
            for (const [, c] of [...calls].sort((a, b) => a[0] - b[0])) events.push(callEvent(c));
            calls.clear();
          }
        }
      }
      return events;
    },
    end: finish,
  };
}

export function openaiResponses() {
  const calls = new Map();
  const emitted = new Set();
  let done = false;
  const index = p => {
    if (!Number.isSafeInteger(p.output_index) || p.output_index < 0) fail();
    return p.output_index;
  };
  const add = (i, item) => {
    if (!object(item) || !string(item.call_id) || !string(item.name)) fail();
    const old = calls.get(i);
    if (old && (old.id !== item.call_id || old.name !== item.name)) fail();
    if (!old) calls.set(i, { id: item.call_id, name: item.name, args: item.arguments ?? '' });
  };
  const emit = (i, args) => {
    if (emitted.has(i)) return [];
    const c = calls.get(i);
    if (!c) fail();
    if (args != null) {
      if (!string(args) || (c.args && c.args !== args)) fail();
      c.args = args;
    }
    const result = callEvent(c);
    emitted.add(i);
    calls.delete(i);
    return [result];
  };
  const finish = () => {
    if (!done) fail();
    return [];
  };
  return {
    request: input => request(input, true),
    decode(frame) {
      if (done) fail();
      const p = parse(frame);
      const type = p.type ?? frame.event;
      if (!string(type) || p.error || ['error', 'response.failed', 'response.cancelled'].includes(type)) fail();
      if (type === 'response.output_text.delta' || type === 'response.refusal.delta'
        || type === 'response.reasoning_summary_text.delta') {
        if (!string(p.delta)) fail();
        return p.delta ? [{ type: type === 'response.reasoning_summary_text.delta' ? 'reasoning' : 'text', text: p.delta }] : [];
      }
      if (type === 'response.output_item.added' || type === 'response.output_item.done') {
        if (!object(p.item)) fail();
        if (p.item.type !== 'function_call') {
          if (p.item.type === 'message' || p.item.type === 'reasoning') return [];
          return [{ type: 'extension', name: type, data: p }];
        }
        const i = index(p);
        if (emitted.has(i)) return [];
        add(i, p.item);
        return type.endsWith('.done') ? emit(i, p.item.arguments) : [];
      }
      if (type === 'response.function_call_arguments.delta') {
        const c = calls.get(index(p));
        if (!c || !string(p.delta)) fail();
        c.args += p.delta;
        return [];
      }
      if (type === 'response.function_call_arguments.done') return emit(index(p), p.arguments);
      if (type === 'response.completed' || type === 'response.incomplete') {
        if (!object(p.response) || calls.size) fail();
        const reason = type === 'response.completed' ? 'stop'
          : p.response.incomplete_details?.reason === 'max_output_tokens' ? 'max-tokens' : null;
        if (!reason) fail();
        const events = [];
        if (p.response.usage != null) events.push(usage(p.response.usage, true));
        done = true;
        events.push({ type: 'done', reason });
        return events;
      }
      if (['response.created', 'response.in_progress', 'response.output_text.done',
        'response.content_part.added', 'response.content_part.done',
        'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done',
        'response.reasoning_summary_text.done'].includes(type)) return [];
      return [{ type: 'extension', name: type, data: p }];
    },
    end: finish,
  };
}
