import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DISPLAY, PROVIDER } from './config.js';

const conversation = new Set(['user', 'goal', 'agent-message', 'subagent-settled', 'compact-checkpoint']);

// A text-only endpoint must not silently discard attachments, earlier messages
// from the same turn, or structured results and turn them into a new prompt.
export function userText(input) {
  const [message] = input.messages;
  if (input.messages.length !== 1 || message.role !== 'user' || !message.content.length ||
      message.content.some(block => block.type !== 'text')) {
    throw new Error('目标接口只能接收一条纯文本用户消息，请用原生结构传递多条消息、附件或工具结果');
  }
  return message.content.map(b => b.text).join('');
}

async function imageBlock(ctx, block, signal) {
  if (block.mimeType && typeof block.data === 'string') return { type: 'image', mimeType: block.mimeType, data: block.data };
  const attachments = ctx.get('attachments');
  if (!attachments) throw new Error('当前 DSH 无法读取图片附件');
  const stored = await attachments.readImage(block.attachment, signal);
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') };
}

// A failed turn may leave user messages but no assistant message in the
// projected history. Only forward user events from the active host turn.
function currentUsers(session) {
  const events = session?.snapshotEvents?.();
  if (!Array.isArray(events)) return;
  const ids = new Set();
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, data } = events[i];
    if (type === 'turn/end') return;
    if (type === 'turn/start') return ids;
    if (type === 'user/message' && (!data?.source || data.source.kind === 'user')) {
      if (!data?.id) return;
      ids.add(data.id);
    }
  }
}

// Only a committed assistant message on the same route and local session can advance a remote cursor.
export async function makeInput(ctx, route, options, signal, codec) {
  const { sessionId = randomUUID(), messages, reasoningEffort, maxTokens, temperature, stop } = options;
  const direct = route.delivery === 'direct';
  const session = direct && ctx.agents?.get(sessionId)?.session;
  const results = new Set();
  let cursor;
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i];
    if (role !== 'assistant') continue;
    // Switching models, branching, or changing deployments starts a fresh
    // remote conversation. Never reconstruct a transcript as user input.
    if (direct) start = i + 1;
    const state = source?.replayState?.response;
    if (source?.provider === PROVIDER && source.model === route.id &&
        state?.version === 1 && state.key === route.key && state.sessionId === sessionId) {
      if (state.pending) {
        start = messages.findIndex((m, index) => index > i && m.role === 'user' && (!m.source || m.source.kind === 'user'));
        if (start < 0) throw new Error('远端事件流已中断，不能从未完成的工具步骤自动重发。请发送新消息。');
        // A stopped display step may be the last durable message. A new
        // user turn can reuse the native conversation, never the pending run.
        if (direct) cursor = state.remoteSessionId;
        break;
      }
      cursor = state.remoteSessionId;
      if (direct) {
        if (!cursor) throw new Error('找不到已提交的原生会话标识，请新建会话');
        for (const block of messages[i].content) {
          if (block.type === 'tool-call' && block.name !== DISPLAY && route.allowTools.includes(block.name)) {
            results.add(block.id);
          }
        }
      }
      if (state.checkpoint !== undefined && codec.restore) await codec.restore(structuredClone(state.checkpoint));
      if (route.history === 'delta' && cursor) start = i + 1;
    }
    break;
  }
  const input = {
    sessionId, runId: randomUUID(), remoteSessionId: cursor, model: route.model,
    messages: [], tools: (options.tools ?? []).filter(t => t.name !== DISPLAY && route.allowTools.includes(t.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters })),
    reasoningEffort, maxTokens, temperature, stop,
  };
  if (direct && route.workspace === 'session') {
    const cwd = session?.header?.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('找不到当前 DSH 会话的工作目录');
    input.workspace = cwd;
  }
  if (route.includeContext === true && options.system) {
    input.messages.push({ role: 'system', content: [{ type: 'text', text: options.system }] });
  }
  const hidden = new Set();
  const activeUsers = direct ? currentUsers(session) : undefined;
  for (const message of messages.slice(start)) {
    signal.throwIfAborted();
    const { role, id, source } = message;
    if (direct && role !== 'tool' && (role !== 'user' || (source && source.kind !== 'user'))) continue;
    if (role === 'user' && activeUsers && !activeUsers.has(id)) continue;
    if (route.includeContext !== true && (role === 'system' || role === 'developer' ||
        (role === 'user' && source?.kind && !conversation.has(source.kind)))) continue;
    const toolCallId = message.toolCallId ?? source?.callId;
    if (direct && role === 'tool' && !results.delete(toolCallId)) continue;
    if (role === 'tool' && hidden.has(toolCallId)) continue;
    const content = [];
    for (const block of message.content) {
      if (block.type === 'reasoning') continue;
      if (direct && block.type === 'tool-call') throw new Error('不能将工具调用作为用户输入发送');
      if (block.type === 'tool-call' && block.name === DISPLAY) {
        hidden.add(block.id);
        continue;
      }
      if (block.type === 'image') {
        if (route.images !== true) throw new Error('该 Agent 尚未声明图片输入能力');
        content.push(await imageBlock(ctx, block, signal));
      } else if (block.type === 'text') {
        content.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool-call') {
        content.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments });
      } else throw new Error('不支持的会话内容类型：' + block.type);
    }
    if (content.length || role === 'tool') input.messages.push({ id, role, content,
      ...(role === 'tool' ? { toolCallId, isError: Boolean(message.isError) } : {}) });
  }
  if (!input.messages.some(m => m.role === 'tool' || m.role === 'user')) throw new Error('缺少可发送给远端的用户输入或工具结果');
  return input;
}
