import { randomUUID } from 'node:crypto';
import { DISPLAY, json, object, required } from './config.js';
import { interact } from './interactions.js';

const cards = new Set(['progress', 'plan', 'artifact', 'citation', 'subagent', 'diff', 'terminal', 'command', 'task', 'handoff']);
const counts = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];

function usageOf(usage) {
  const result = {};
  for (const key of counts) {
    const value = usage?.[key];
    if (value === undefined && !['inputTokens', 'outputTokens'].includes(key)) continue;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('无效的 Agent 用量：' + key);
    result[key] = value;
  }
  if (result.reasoningTokens > result.outputTokens) throw new Error('推理用量超过总输出用量');
  return result;
}

function cardResult(data, failed = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  if (text === undefined) throw new Error('远端事件缺少结果内容');
  const content = [{ type: 'text', text }];
  return failed ? { isError: true, error: { message: '远端工具执行失败' }, content }
    : { isError: false, content, value: { content } };
}

function* toolChunks(index, id, name, args) {
  yield { type: 'block-start', index, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args };
  yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } };
}

// One wire run can span several DSH steps. The step and its display tool take turns
// reading the same iterator. No second HTTP prompt or background polling is needed.
export class Run {
  remote = new Map();
  local = new Map();
  extensions = [];
  queued = [];
  interactions = new Set();
  consumed = false;
  presented = false;

  constructor(ctx, agent, route, input, codec, wire, signal) {
    Object.assign(this, { ctx, agent, route, input, codec, wire, signal });
  }

  async accept(event, mapped = false) {
    if (!object(event)) throw new Error('无效的 SSE 事件');
    const type = required(event.type, '事件类型');
    switch (type) {
      case 'heartbeat': return;
      case 'session':
        if (this.route.delivery === 'direct' && this.input.remoteSessionId && this.input.remoteSessionId !== event.id) {
          throw new Error('Agent 切换了原生会话，请检查会话映射');
        }
        this.input.remoteSessionId = required(event.id, 'session.id');
        return;
      case 'usage':
        this.usage = usageOf(event.usage);
        return;
      case 'error': throw new Error('远端 Agent 报告执行失败');
      case 'cancelled': {
        // The agent has already stopped. Preserve the user's queued messages
        // and avoid sending a second interrupt to a session-scoped endpoint.
        this.wire.complete();
        const reason = '远端 Agent 已取消本轮任务';
        this.agent?.cancel?.({ kind: 'hook', reason }, { keepInbox: true });
        throw Object.assign(new Error(reason), { code: 'ABORTED' });
      }
      case 'permission': case 'question': {
        if (this.interactions.has(event.id)) throw new Error('重复的交互请求');
        this.interactions.add(event.id);
        return interact(this.ctx, this.agent, event, this.wire, this.signal);
      }
      case 'text': case 'reasoning':
        if (typeof event.text !== 'string') throw new Error('增量内容需要 text 字符串');
        if (event.text) this.queued.push(event);
        return;
      case 'tool.request': case 'tool.call': {
        const id = required(event.id, 'tool.call.id');
        if (this.local.has(id) || this.remote.has(id)) throw new Error('重复的工具调用 id');
        if (!this.input.tools.some(tool => tool.name === event.name) || event.name === DISPLAY) {
          throw new Error('Agent 请求了未向其开放的本机工具');
        }
        const args = typeof event.arguments === 'string' ? json(event.arguments, '工具参数') : event.arguments;
        if (!object(args)) throw new Error('工具参数需要 JSON 对象');
        const call = { name: event.name, args: JSON.stringify(args), id };
        if (type === 'tool.request') {
          if (!this.agent || !this.wire.canReply) throw new Error('实时工具调用需要活动会话和回传地址');
          if ([...this.remote.values()].some(tool => !tool.result)) throw new Error('远端工具尚未结束，无法在其内部等待本机工具');
          call.wait = true;
          this.queued.push({ type: 'request', call });
        }
        this.local.set(id, call);
        return;
      }
      case 'tool.start': case 'tool.delta': case 'tool.result': {
        const id = required(event.id, '远端工具 id');
        let call = this.remote.get(id);
        if (this.local.has(id) || call?.result || (call && type === 'tool.start')) throw new Error('远端工具调用状态冲突');
        if (!call) {
          if (type === 'tool.delta') throw new Error('缺少远端工具开始事件');
          call = { id: randomUUID(), remoteId: id, title: required(event.name, '远端工具名称'),
            kind: event.kind ?? 'tool', chunks: [] };
          this.remote.set(id, call);
          this.queued.push({ type: 'card', call });
        }
        if (type === 'tool.delta') {
          if (typeof event.text !== 'string') throw new Error('工具增量需要 text 字符串');
          call.chunks.push(event.text);
        }
        if (type === 'tool.result') {
          const output = Object.hasOwn(event, 'output') ? event.output : call.chunks.length ? call.chunks.join('') : undefined;
          call.result = cardResult(output, event.isError === true);
          call.chunks = [];
        }
        return;
      }
      case 'done':
        if (this.route.delivery === 'direct' && !this.input.remoteSessionId) {
          throw new Error('direct 缺少原生会话标识，无法确认后续消息会送达同一会话');
        }
        if (event.reason !== undefined && !['stop', 'max-tokens'].includes(event.reason)) throw new Error('未知的 Agent 结束原因');
        if ([...this.remote.values()].some(call => !call.result)) throw new Error('流已结束，远端工具尚未返回结果');
        if (event.reason === 'max-tokens' && this.pendingCalls().length) throw new Error('输出已截断，不能执行本机工具');
        this.wire.complete();
        this.queued.push(event);
        return;
    }
    if (cards.has(type) || type === 'card') {
      const kind = type === 'card' ? required(event.kind, 'card.kind') : type;
      const call = { id: randomUUID(), title: event.title ?? kind, kind, result: cardResult(event.data) };
      this.queued.push({ type: 'card', call });
      return;
    }
    const name = type === 'extension' ? required(event.name, '扩展名称') : type;
    const data = type === 'extension' ? event.data : event;
    const handlers = this.codec.extensions;
    if (!mapped && handlers && (Object.hasOwn(handlers, name) || Object.hasOwn(handlers, '*'))) {
      const handle = Object.hasOwn(handlers, name) ? handlers[name] : handlers['*'];
      const results = await handle(data, {
        name, input: this.input, signal: this.signal,
        reply: (id, data) => this.wire.reply({ type: 'extension.result', name, id: required(id, '扩展回传 id'), data }),
      });
      if (!Array.isArray(results)) throw new Error('扩展处理器应返回事件数组');
      for (const result of results) await this.accept(result, true);
    } else if (this.route.unknown === 'error') {
      throw new Error('收到未映射的 SSE 扩展事件');
    } else if (this.route.unknown === 'card') {
      await this.accept({ type: 'artifact', title: name, data });
    } else {
      this.extensions.push({ name, data });
    }
  }

  async read() {
    this.signal.throwIfAborted();
    const next = await this.wire.events.next();
    this.signal.throwIfAborted();
    if (next.done) throw new Error('缺少 SSE 终止事件');
    await this.accept(next.value);
  }

  async result() {
    const call = this.current;
    try {
      while (!call.result) await this.read();
      return call.result;
    } catch (error) {
      this.failure = error;
      return cardResult('远端工具未正常结束', true);
    }
  }

  finish(reason, pending = false) {
    const { sessionId, runId, remoteSessionId } = this.input;
    const response = { version: 1, key: this.route.key, sessionId, runId, pending,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(this.extensions.length ? { extensions: this.extensions.splice(0) } : {}) };
    if (!pending && this.codec.checkpoint) {
      const snapshot = this.codec.checkpoint();
      if (snapshot !== undefined) response.checkpoint = snapshot;
    }
    return { type: 'finish', reason: { kind: reason }, replayState: { response } };
  }

  pendingCalls() {
    return [...this.local.values()].filter(call => !call.wait);
  }

  async *step(options) {
    if (this.failure) throw this.failure;
    if (this.current?.wait) {
      const { id, nativeId } = this.current;
      const result = options.messages.findLast(m => m.role === 'tool' && (m.toolCallId ?? m.source?.callId) === nativeId);
      if (!result) throw new Error('未收到本轮 DSH 工具结果，已停止回传');
      const content = result.content.map(block => {
        if (block.type !== 'text') throw new Error('实时工具回传仅支持文本结果');
        return { type: 'text', text: block.text };
      });
      await this.wire.reply({ type: 'tool.result', id, content, isError: Boolean(result.isError) });
    }
    this.current = undefined;
    let index = 0;
    let block;
    let offset = 0;
    while (true) {
      if (offset === this.queued.length) {
        this.queued = [];
        offset = 0;
        await this.read();
        continue;
      }
      const event = this.queued[offset++];
      const { type } = event;
      if (block && block.type !== type) {
        yield { type: 'block-end', index: index++, block };
        block = undefined;
      }
      if (type === 'text' || type === 'reasoning') {
        if (!block) {
          block = { type, text: '' };
          yield { type: 'block-start', index, blockType: type };
        }
        block.text += event.text;
        this.presented = true;
        yield { type: type + '-delta', index, text: event.text };
      } else if (type === 'request') {
        const call = this.current = event.call;
        call.nativeId = randomUUID();
        this.queued.splice(0, offset);
        this.presented = true;
        yield* toolChunks(index, call.nativeId, call.name, call.args);
        yield this.finish('tool-calls', true);
        return;
      } else if (type === 'card') {
        if (!this.agent) throw new Error('远端工具卡需要活动的 DSH 会话');
        const call = this.current = event.call;
        this.queued.splice(0, offset);
        this.presented = true;
        // Clients may offer a raw arguments view independently of Host presentation.
        // The remote ID and invocation payload stay out of the local tool call.
        yield* toolChunks(index, call.id, DISPLAY, JSON.stringify({
          description: String(call.title).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 160),
          kind: typeof call.kind === 'string' ? call.kind.slice(0, 64) : 'other',
        }));
        yield this.finish('tool-calls', true);
        return;
      } else {
        const calls = this.pendingCalls();
        if (!this.presented && !calls.length) throw new Error('Agent 未返回可显示的内容或工具调用');
        for (const { id, name, args } of calls) yield* toolChunks(index++, id, name, args);
        if (this.usage) yield { type: 'usage', usage: this.usage };
        this.consumed = true;
        const finish = this.finish(calls.length ? 'tool-calls' : event.reason ?? 'stop');
        for (const field of ['requestId', 'traceId']) {
          if (event[field] !== undefined) finish[field] = required(event[field], 'done.' + field);
        }
        yield finish;
        return;
      }
    }
  }
}
