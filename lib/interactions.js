import { DISPLAY, object, required } from './config.js';

// Intent changes presentation only. Unknown or incomplete intents use the
// ordinary question UI, which has the same answer format on every DSH version.
function intentFor(intent, question, count) {
  if (!object(intent) || !question.detail || question.multiSelect || !question.options) return;
  const labels = question.options.map(option => option.label);
  if (!labels.includes(intent.approve)) return;
  if (intent.kind === 'plan-review') return { kind: 'plan-review', approve: intent.approve };
  // The common contract across DSH versions supports two one-shot actions.
  // Never offer a persistent grant or load a remote icon for a remote request.
  if (intent.kind !== 'approval' || count !== 1 || labels.length !== 2 ||
      intent.approve === intent.reject || !labels.includes(intent.reject)) return;
  return { kind: 'approval', approve: intent.approve, reject: intent.reject };
}

function question(item, count) {
  const result = { id: required(item?.id, 'question.id'), question: required(item?.question, 'question.question') };
  if (item.header) result.header = required(item.header, 'question.header');
  if (item.detail) result.detail = required(item.detail, 'question.detail');
  if (item.multiSelect === true) result.multiSelect = true;
  if (item.options !== undefined) {
    if (!Array.isArray(item.options)) throw new Error('question.options 应为数组');
    result.options = item.options.map(o => ({
      label: required(o?.label, 'option.label'), ...(o.description ? { description: required(o.description, 'option.description') } : {}),
    }));
  }
  const intent = intentFor(item.intent, result, count);
  if (intent) result.intent = intent;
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
    const items = event.questions.map(item => question(item, event.questions.length));
    if (new Set(items.map(item => item.id)).size !== items.length) throw new Error('重复的 question.id');
    result = await questions.ask({ agent, signal, questions: items });
  }
  signal.throwIfAborted();
  await wire.reply({ id, type: event.type + '.result', ...result });
}
