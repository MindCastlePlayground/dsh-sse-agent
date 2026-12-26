import { randomUUID } from 'node:crypto';
import { DISPLAY, PROVIDER } from './config.js';

const conversation = new Set(['user', 'goal', 'agent-message', 'subagent-settled', 'compact-checkpoint']);

async function imageBlock(ctx, block, signal) {
  if (block.mimeType && typeof block.data === 'string') return { type: 'image', mimeType: block.mimeType, data: block.data };
  const attachments = ctx.get('attachments');
  if (!attachments) throw new Error('当前 DSH 无法读取图片附件');
  const stored = await attachments.readImage(block.attachment, signal);
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') };
}

// Only a committed assistant message on the same route and local session can advance a remote cursor.
export async function makeInput(ctx, route, options, signal, codec) {
  const { sessionId = randomUUID(), messages, reasoningEffort, maxTokens, temperature, stop } = options;
  let cursor;
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i];
    if (role !== 'assistant') continue;
    const state = source?.replayState?.response;
    if (source?.provider === PROVIDER && source.model === route.id &&
        state?.version === 1 && state.key === route.key && state.sessionId === sessionId) {
      if (state.pending) {
        start = messages.findIndex((m, index) => index > i && m.role === 'user' && (!m.source || m.source.kind === 'user'));
        if (start < 0) throw new Error('远端事件流已中断，不能从未完成的工具步骤自动重发。请发送新消息。');
        break;
      }
      cursor = state.remoteSessionId;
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
  if (route.includeContext === true && options.system) {
    input.messages.push({ role: 'system', content: [{ type: 'text', text: options.system }] });
  }
  const hidden = new Set();
  for (const message of messages.slice(start)) {
    signal.throwIfAborted();
    const { role, id, source } = message;
    if (route.includeContext !== true && (role === 'system' || role === 'developer' ||
        (role === 'user' && source?.kind && !conversation.has(source.kind)))) continue;
    const toolCallId = message.toolCallId ?? source?.callId;
    if (role === 'tool' && hidden.has(toolCallId)) continue;
    const content = [];
    for (const block of message.content) {
      if (block.type === 'reasoning') continue;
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
