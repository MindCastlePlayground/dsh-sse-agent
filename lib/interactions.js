import { DISPLAY, required } from './config.js';

function question(item) {
  const result = { id: required(item?.id, 'question.id'), question: required(item?.question, 'question.question') };
  if (item.header) result.header = required(item.header, 'question.header');
  if (item.multiSelect === true) result.multiSelect = true;
  if (item.options) result.options = item.options.map(o => ({
    label: required(o?.label, 'option.label'), ...(o.description ? { description: required(o.description, 'option.description') } : {}),
  }));
  return result;
}

export async function interact(ctx, agent, event, wire, signal) {
  const id = required(event.id, '交互 id');
  if (!agent || !wire.canReply) throw new Error('远端交互需要 DSH 会话和 replyUrl 或协议 reply 方法');
  let result;
  if (event.type === 'permission') {
    const approval = ctx.get('approval');
    const reason = required(event.reason, 'permission.reason');
    const outcome = await approval?.request({ agent, signal, toolName: DISPLAY, reason });
    // A remote request never persists a grant. Only the native approval service can authorize it.
    result = { approved: outcome === 'allowed-once' };
  } else {
    if (!Array.isArray(event.questions) || !event.questions.length) throw new Error('缺少要询问的问题');
    const questions = ctx.get('userQuestions');
    if (!questions) throw new Error('当前 DSH 不支持交互提问');
    result = await questions.ask({ agent, signal, questions: event.questions.map(question) });
  }
  signal.throwIfAborted();
  await wire.reply({ id, type: event.type + '.result', ...result });
}
