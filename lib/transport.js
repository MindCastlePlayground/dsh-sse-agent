import { endpoint, object, required, json } from './config.js';
import { parseSSE } from './sse.js';
import { createCodec } from './catalog.js';

// Only the opt-in verifier reads the agent's own persisted transcript. A reader
// gets a same-origin GET client, never a way to replay the prompt.
export async function readSession(route, remoteSessionId, signal) {
  const codec = await createCodec(route);
  if (typeof codec.readSession !== 'function') {
    throw Object.assign(new Error('当前外挂未提供原生会话读回接口'), { code: 'NO_SESSION_READER' });
  }
  const wire = transport(route, codec, { remoteSessionId }, { signal });
  return codec.readSession(required(remoteSessionId, 'remoteSessionId'), {
    signal,
    json: plan => wire.read({ ...plan, method: 'GET' }),
  });
}

function headersFor(route, extra, env) {
  const headers = new Headers(extra);
  function credential(key) {
    const value = env[required(key, '凭据环境变量名')];
    if (!value) throw new Error('未设置 SSE 凭据环境变量 ' + key);
    if (/[\r\n]/.test(value)) throw new Error('SSE 请求头凭据格式无效');
    return value;
  }
  try {
    if (route.tokenEnv) headers.set('authorization', 'Bearer ' + credential(route.tokenEnv));
    for (const [name, key] of Object.entries(route.headerEnv ?? {})) headers.set(name, credential(key));
  } catch (error) {
    if (error instanceof TypeError) throw new Error('SSE 请求头格式无效');
    throw error;
  }
  return headers;
}

export function transport(route, codec, input, { signal, attribution = {}, fetch: send = fetch, env = process.env }) {
  let opened = false;
  let completed = false;
  let lastEventId;
  const metadata = () => ({ sessionId: input.sessionId, runId: input.runId, remoteSessionId: input.remoteSessionId, lastEventId });
  async function http(plan, sse, abort = signal) {
    abort.throwIfAborted();
    const url = endpoint(plan.url ?? route.url, route.url);
    const method = plan.method ?? 'POST';
    const headers = headersFor(route, { ...plan.headers, ...attribution }, env);
    headers.set('accept', sse ? 'text/event-stream' : 'application/json');
    if (plan.rawBody !== undefined && plan.body !== undefined) throw new Error('请求只能指定 body 或 rawBody');
    const body = plan.body === undefined ? plan.rawBody : JSON.stringify(plan.body);
    if (body !== undefined && /^(GET|HEAD)$/i.test(method)) throw new Error('GET 或 HEAD 请求不应携带请求体');
    if (plan.body !== undefined) headers.set('content-type', 'application/json');
    let response;
    try {
      response = await send(url, { method, body, headers, signal: abort, redirect: 'error' });
    } catch {
      abort.throwIfAborted();
      throw new Error('SSE 请求连接失败');
    }
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error('SSE 服务返回 HTTP ' + response.status);
      error.code = 'HTTP_' + response.status;
      error.status = response.status;
      throw error;
    }
    if (sse && (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream')) {
      await response.body?.cancel();
      throw new Error('SSE 响应需要 text/event-stream');
    }
    return response;
  }

  const api = {
    signal,
    started() { opened = true; },
    async *frames(plan, onOpen) {
      const response = await http(plan, true);
      // Some services broadcast on a shared subscription. Wait for the real
      // response headers before submitting, even if no event has arrived yet.
      if (onOpen) {
        try {
          signal.throwIfAborted();
          await onOpen();
        } catch (error) {
          await response.body.cancel().catch(() => {});
          throw error;
        }
      }
      opened = true;
      for await (const frame of parseSSE(response.body, { signal, maxEventBytes: route.maxEventBytes })) {
        signal.throwIfAborted();
        lastEventId = frame.id;
        yield frame;
      }
    },
    async json(plan) {
      const response = await http(plan, false);
      return json(await response.text(), 'Agent 控制响应');
    },
    async send(plan) {
      const response = await http(plan, false);
      await response.body?.cancel();
    },
  };
  async function control(kind, data, abort) {
    const body = { ...metadata(), ...data };
    const plan = codec[kind] ? await codec[kind](body) : { url: route[kind + 'Url'], body };
    if (kind === 'cancel' && plan === null) return;
    if (!plan?.url) throw new Error('此 Agent 未配置 ' + kind + ' 控制地址');
    const response = await http(plan, false, abort);
    await response.body?.cancel();
  }

  async function* events() {
    if (codec.stream) {
      // A protocol may chain multiple subscriptions. Its generator owns the end and resume semantics.
      const source = await codec.stream(input, api);
      if (typeof source?.[Symbol.asyncIterator] !== 'function') throw new Error('stream 应返回异步事件流');
      for await (const event of source) {
        signal.throwIfAborted();
        yield event;
      }
      throw new Error('外挂事件流提前结束，未收到终止事件');
    }
    let plan = await codec.request(input, api);
    if (!object(plan)) throw new Error('协议适配器没有生成请求');
    let resumed = false;
    for (;;) {
      const response = await http(plan, true);
      opened = true;
      const reader = parseSSE(response.body, { signal, maxEventBytes: route.maxEventBytes });
      let interrupted;
      try {
        for (;;) {
          let item;
          try { item = await reader.next(); }
          catch (error) {
            signal.throwIfAborted();
            if (error instanceof RangeError) throw error;
            interrupted = true;
            break;
          }
          if (item.done) break;
          const frame = item.value;
          signal.throwIfAborted();
          const decoded = await codec.decode(frame, api);
          if (!Array.isArray(decoded)) throw new Error('decode 应返回事件数组');
          lastEventId = frame.id;
          yield* decoded;
        }
      } finally {
        await reader.return();
      }
      signal.throwIfAborted();
      if (!interrupted && codec.end) yield* await codec.end(api);
      // Only an explicit codec contract may resubscribe to an existing run. Never replay its submission.
      if (resumed || !codec.resume || !lastEventId) throw new Error('SSE 流提前断开，未收到终止事件');
      const next = await codec.resume(metadata(), api);
      if (next?.method !== 'GET' || !next.url) throw new Error('断线续接需要已有任务的 GET 订阅地址');
      plan = { ...next, headers: { ...next.headers, 'last-event-id': lastEventId } };
      resumed = true;
    }
  }

  return {
    events: events(),
    read: api.json,
    reply: data => control('reply', data, signal),
    canReply: Boolean(codec.reply || route.replyUrl),
    complete() { completed = true; },
    async close() {
      if (opened && !completed && (codec.cancel || route.cancelUrl)) {
        await control('cancel', {}, AbortSignal.timeout(5000));
      }
    },
  };
}
