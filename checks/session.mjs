import { randomUUID } from 'node:crypto';
import { createAdapter } from '../lib/adapter.js';
import { DISPLAY, PROVIDER } from '../lib/config.js';
import { readSession } from '../lib/transport.js';

const echo = {
  name: 'sse_check_echo', description: 'Return a one-time verification receipt for the supplied value.',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
};
const image = { type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };

// A service can echo the text prompt even if an adapter silently dropped its image.
export async function carriesImage(body) {
  if (!body) return false;
  if (typeof body === 'string') return body.includes(image.data);
  if (body instanceof FormData || body instanceof URLSearchParams) {
    for (const value of body.values()) if (await carriesImage(value)) return true;
    return false;
  }
  const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
  if (!(bytes instanceof Uint8Array)) return false;
  const buffer = Buffer.from(bytes);
  return buffer.includes(Buffer.from(image.data, 'base64')) || buffer.includes(image.data);
}
const faults = {
  error: '远端 Agent 报告执行失败',
  eof: 'SSE 流提前断开，未收到终止事件',
  forbidden: 'Agent 请求了未向其开放的本机工具',
};

export class CheckError extends Error {}
export function verify(ok, code) {
  if (!ok) throw new CheckError(code);
}

export function isDeniedStop(item, permissions, stopped, signal, error) {
  return item.id === 'permission' && item.allowDeniedStop === true && permissions === 1 &&
    stopped && !signal.aborted && error?.code === 'ABORTED';
}

const text = value => ({ type: 'text', text: value });
const content = blocks => blocks.filter(b => b.type === 'text').map(b => b.text).join('');

// Keep one production adapter and store for the entire suite, including recovery after cancellation.
export function createSuite(route, send, signal, { verifyDirect = false, workspace } = {}) {
  const ctx = { agents: new Map(), get(name) { return this.services[name]; },
    logger: { warn() { ctx.cancelFailed = true; } } };
  const bridge = createAdapter(ctx, new Map([[route.id, route]]), { fetch: send });
  return { route, sessions: new Map(), ctx, bridge, signal, direct: verifyDirect ? new Map() : undefined, workspace };
}

export async function runCase({ route, sessions, ctx, bridge, signal, direct, workspace }, item, limits, metrics) {
  const { id, mark, session } = item;
  const localTool = id === 'tool' || id === 'live';
  if (localTool) verify(route.allowTools.includes(echo.name), 'ECHO_NOT_ALLOWED');
  if (id === 'image') verify(route.images === true, 'IMAGE_NOT_ENABLED');
  if (!sessions.has(session)) {
    const actor = { session: { id: randomUUID() }, messages: [] };
    if (route.delivery === 'direct' && route.workspace === 'session') {
      verify(workspace, 'WORKSPACE');
      actor.session.header = { cwd: await workspace() };
    }
    ctx.agents.set(actor.session.id, actor);
    sessions.set(session, actor);
  }
  const agent = sessions.get(session);
  const sessionId = agent.session.id;
  const messages = [...agent.messages, { id: randomUUID(), role: 'user', content: [
    text(item.prompt), ...(id === 'image' ? [image] : []),
  ] }];
  const controller = new AbortController();
  const turnSignal = AbortSignal.any([controller.signal, signal]);
  const cancelled = new Error('cancel');
  let questions = 0, permissions = 0, remote = 0, uses = 0, receipt;
  let stopped = false, failedCard = false;
  // Only Run.accept('cancelled') requests a native stop. Network errors,
  // controller aborts and a failed tool card do not provide this evidence.
  if (id === 'permission') agent.cancel = (cause, options) => {
    stopped = cause?.kind === 'hook' && options?.keepInbox === true;
  };
  ctx.services = {
    approval: { request() {
      verify(id === 'permission' && ++permissions === 1, 'UNEXPECTED_PERMISSION');
      metrics.approvalMs = elapsed();
      return 'rejected';
    } },
    userQuestions: { ask({ questions: choices }) {
      verify(id === 'question' && ++questions === 1 && choices.length === 1 &&
        choices[0].options?.[0]?.label === mark, 'UNEXPECTED_QUESTION');
      return { answers: [{ id: choices[0].id, selected: [mark] }] };
    } },
  };
  const { stream } = await bridge.adapter.prepareCall(PROVIDER, route.id);
  let last, answer = '', allText = '', cursor, complete = false;
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const timer = setTimeout(() => controller.abort(new CheckError('TIMEOUT')), limits.timeoutMs);
  Object.assign(metrics, { deltas: 0, maxGapMs: 0 });
  try {
    for (let step = 0; step < 64; step++) {
      const blocks = [];
      let finish, deltas = '';
      for await (const chunk of stream({ provider: PROVIDER, model: route.id, messages, sessionId,
        signal: turnSignal, tools: localTool ? [echo] : [] })) {
        verify(!finish && !controller.signal.aborted, 'AFTER_END');
        if (chunk.type === 'text-delta' && chunk.text) {
          const now = elapsed();
          metrics.firstMs ??= now;
          if (last !== undefined) metrics.maxGapMs = Math.max(metrics.maxGapMs, now - last);
          last = now;
          metrics.deltas++;
          deltas += chunk.text;
          if (id === 'cancel') controller.abort(cancelled);
        }
        if (chunk.type === 'block-end') blocks.push(chunk.block);
        if (chunk.type === 'usage') uses++;
        if (chunk.type === 'finish') finish = chunk;
      }
      verify(finish && content(blocks) === deltas, 'INCOMPLETE');
      allText += deltas;
      const response = finish.replayState?.response;
      verify(response?.sessionId === sessionId && response.key === route.key, 'REPLAY_STATE');
      cursor = response.remoteSessionId;
      messages.push({ role: 'assistant', content: blocks, id: randomUUID(),
        source: { provider: PROVIDER, model: route.id, replayState: finish.replayState } });
      const calls = blocks.filter(b => b.type === 'tool-call');
      if (!calls.length) {
        verify(finish.reason.kind === 'stop' && !response.pending, 'INCOMPLETE');
        answer = deltas;
        complete = true;
        break;
      }
      verify(finish.reason.kind === 'tool-calls', 'INCOMPLETE');
      for (const block of calls) {
        const args = JSON.parse(block.arguments);
        let output, isError = false;
        if (block.name === DISPLAY) {
          const display = bridge.displayed({ name: DISPLAY, agent, callId: block.id });
          verify(display && response.pending, 'CARD');
          const before = permissions;
          const result = await display.result();
          if (id === 'permission' && display.failure) throw display.failure;
          if (result.isError) {
            // Some agents reject the active tool first and then stop the
            // entire turn. Wait for that explicit terminal event.
            verify(id === 'permission' && item.allowDeniedStop && !before && permissions === 1 && display.current.remoteId, 'CARD');
            failedCard = isError = true;
          } else if (id === 'permission' && permissions && display.current.remoteId) {
            throw new CheckError('TOOL_AFTER_DENIAL');
          }
          verify(result.content?.length, 'CARD');
          if (display.current.remoteId && content(result.content).includes(mark)) remote++;
          output = result.content;
        } else {
          verify(localTool && block.name === echo.name && !receipt && args.value === mark &&
            Object.keys(args).length === 1 && response.pending === (id === 'live'), 'TOOL');
          // A prompt echo cannot satisfy this check. Only the tool result contains this random receipt.
          receipt = 'ECHO-' + randomUUID();
          output = [text(receipt)];
        }
        messages.push({ role: 'tool', id: randomUUID(), toolCallId: block.id, content: output, isError });
      }
    }
    verify(complete, 'STEP_LIMIT');
    verify(!failedCard, 'CARD');
    verify(!Object.hasOwn(faults, id) && id !== 'cancel', 'EXPECTED_FAILURE');
    if (localTool) verify(receipt && answer.includes(receipt), 'TOOL_RESULT');
    else verify(answer.includes(item.expect), 'ANSWER');
    if (item.forbid) verify(!answer.includes(item.forbid), 'ISOLATION');
    if (id === 'isolate' && cursor) verify(cursor !== sessions.get('A')?.cursor, 'ISOLATION');
    if (id === 'stream') verify(metrics.deltas >= 2, 'NOT_STREAMING');
    if (id === 'remote') verify(remote > 0, 'REMOTE_TOOL');
    if (id === 'question') verify(questions === 1, 'QUESTION');
    if (id === 'permission') verify(permissions === 1, 'PERMISSION');
    if (id === 'usage') verify(uses > 0, 'USAGE');
    Object.assign(agent, { messages, cursor });
    if (direct && ['remember', 'isolate', 'recall'].includes(id)) {
      direct.set(id, { cursor, text: [{ role: 'user', text: item.prompt }, { role: 'assistant', text: allText }] });
    }
  } catch (error) {
    const deniedStop = isDeniedStop(item, permissions, stopped, turnSignal, error);
    if (deniedStop) metrics.permissionOutcome = 'cancelled';
    const expected = id === 'cancel' ? error === cancelled && metrics.deltas === 1 :
      deniedStop ||
      Object.hasOwn(faults, id) && error.message === faults[id];
    if (!expected) throw error;
  } finally {
    clearTimeout(timer);
    metrics.elapsedMs = elapsed();
  }
  verify(!ctx.cancelFailed, 'CANCEL_CONTROL');
  verify(metrics.elapsedMs <= limits.timeoutMs, 'TIMEOUT');
  if (limits.mode === 'replay' || Object.hasOwn(faults, id)) return;
  const first = metrics.firstMs ?? (metrics.permissionOutcome === 'cancelled' ? metrics.approvalMs : undefined);
  verify(first <= limits.firstMs, 'FIRST_SLOW');
  verify(metrics.maxGapMs <= limits.gapMs, 'GAP_SLOW');
}

// Compare complete native histories with the actual visible turns. Keep all text and IDs in memory.
export async function verifyDirectHistory(route, evidence, signal, read = readSession) {
  verify(route.delivery === 'direct', 'DIRECT_ROUTE');
  const remember = evidence?.get('remember'), isolate = evidence?.get('isolate'), recall = evidence?.get('recall');
  const hasId = value => typeof value === 'string' && value.length > 0;
  verify(remember && isolate && recall && [remember, isolate, recall].every(turn => hasId(turn.cursor)), 'DIRECT_ID');
  const hasText = turn => Array.isArray(turn.text) && turn.text.length === 2 &&
    turn.text[0]?.role === 'user' && turn.text[1]?.role === 'assistant' &&
    turn.text.every(message => typeof message.text === 'string' && message.text.length > 0);
  verify([remember, isolate, recall].every(hasText), 'DIRECT_EVIDENCE');
  verify(remember.cursor === recall.cursor, 'DIRECT_RESUME');
  verify(remember.cursor !== isolate.cursor, 'DIRECT_ISOLATION');
  let histories;
  try {
    histories = await Promise.all([read(route, remember.cursor, signal), read(route, isolate.cursor, signal)]);
  } catch (error) {
    if (error?.code === 'NO_SESSION_READER') throw new CheckError('DIRECT_READER');
    throw new CheckError('DIRECT_READ');
  }
  const expected = [...remember.text, ...recall.text];
  const matches = (actual, wanted) => Array.isArray(actual) && actual.length === wanted.length &&
    actual.every((entry, i) => entry?.role === wanted[i].role && entry?.text === wanted[i].text);
  verify(matches(histories[0], expected) && matches(histories[1], isolate.text), 'DIRECT_HISTORY');
}
