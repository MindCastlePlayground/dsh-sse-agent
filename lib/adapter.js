import { createCodec } from './sdk.js';
import { makeInput } from './input.js';
import { DISPLAY, PROVIDER } from './config.js';
import { transport } from './transport.js';
import { Run } from './run.js';
import { displayPresentation, registerDisplay } from './host.js';

export function createAdapter(ctx, catalog, { attributionHeaders, LlmError, fetch } = {}) {
  const active = new Map();
  const closing = new Set();
  const resolve = (provider, id) => {
    const route = catalog.get(id);
    if (provider !== PROVIDER || !route) throw new Error('请在模型选择器中选择已配置的 SSE Agent');
    return route;
  };

  function release(id) {
    const binding = active.get(id);
    if (!binding) return;
    active.delete(id);
    binding.signal.removeEventListener('abort', binding.onAbort);
    binding.controller.abort();
    const task = binding.close().finally(() => closing.delete(task));
    closing.add(task);
    return task;
  }

  function displayed(exec) {
    if (exec.name !== DISPLAY || !exec.agent) return;
    const run = active.get(exec.agent.session.id)?.run;
    if (run?.agent === exec.agent && run.current && !run.current.wait && run.current.id === exec.callId) return run;
  }

  async function* stream(options) {
    if (options.purpose !== undefined) throw new Error('SSE Agent 仅处理对话，请单独选择辅助模型。');
    const route = resolve(options.provider, options.model);
    const id = options.sessionId ?? Symbol();
    const agent = options.sessionId && ctx.agents.get(options.sessionId);
    let binding = active.get(id);
    if (binding && (binding.run?.route !== route || binding.run.agent !== agent || !binding.run.current || binding.busy ||
        (binding.turnSignal && options.signal !== binding.turnSignal))) {
      throw new Error('同一会话已有 SSE 请求正在处理');
    }
    let paused = false;
    try {
      options.signal?.throwIfAborted();
      if (!binding) {
        const controller = new AbortController();
        const signals = [controller.signal];
        if (options.signal) signals.push(options.signal);
        if (route.timeoutMs) signals.push(AbortSignal.timeout(route.timeoutMs));
        const signal = AbortSignal.any(signals);
        const onAbort = () => { void release(id)?.catch(() => ctx.logger.warn('远端取消请求失败')); };
        binding = { controller, signal, turnSignal: options.signal, onAbort, busy: true, async close() {} };
        active.set(id, binding);
        signal.addEventListener('abort', onAbort, { once: true });
        const codec = await createCodec(route);
        const input = await makeInput(ctx, route, options, signal, codec);
        signal.throwIfAborted();
        const wire = transport(route, codec, input, { signal, fetch, attribution: attributionHeaders?.() });
        binding.run = new Run(ctx, agent, route, input, codec, wire, signal);
        binding.close = async () => {
          try { await wire.events.return(); }
          finally { await wire.close(); }
        };
      }
      binding.busy = true;
      for await (const chunk of binding.run.step(options)) {
        binding.signal.throwIfAborted();
        yield chunk;
      }
      paused = !binding.run.consumed;
    } catch (error) {
      options.signal?.throwIfAborted();
      const timeout = binding?.signal.reason?.name === 'TimeoutError';
      if (!LlmError) throw error;
      throw new LlmError(timeout ? 'SSE Agent 请求超时' : error.message,
        timeout ? 'TIMEOUT' : error.code === 'ABORTED' ? 'ABORTED' : error.status ? 'HTTP_' + error.status : 'INVALID_RESPONSE',
        error.status ? { status: error.status } : undefined);
    } finally {
      if (binding) binding.busy = false;
      if (!paused && active.get(id) === binding) await release(id);
    }
  }

  const adapter = {
    providerInfo: id => ({ id, name: 'SSE Agent' }),
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 0, retryableCodes: [] }),
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes,
    }),
    listModels: async () => [...catalog.values()].map(r => r.info),
    resolveModel: async (provider, model) => resolve(provider, model).info,
    prepareCall: async (provider, model) => ({ model: resolve(provider, model).info, stream }),
    stream,
  };
  function dispose() {
    for (const id of active.keys()) release(id);
    return Promise.all(closing);
  }
  return { adapter, displayed, release, dispose };
}

export function register(ctx, catalog, host) {
  const { adapter, displayed, release, dispose } = createAdapter(ctx, catalog, host);
  registerDisplay(ctx, {
    name: DISPLAY,
    ...displayPresentation,
    description: 'Display an event from the selected remote agent.',
    parameters: { type: 'object', properties: {
      description: { type: 'string' }, kind: { type: 'string' },
    } },
    output: { schema: { type: 'object' }, render: (_args, value) => value.content },
    execute() { throw new Error('当前会话没有匹配的远端事件'); },
  });
  const global = { global: true, prepend: true };
  ctx.on('tools/pre-execute', (exec, next) => displayed(exec) ? { kind: 'allow' } : next(), global);
  ctx.on('tools/execute', (exec, next) => displayed(exec)?.result() ?? next(), global);
  ctx.on('tools/post-execute', (exec, result, next) => displayed(exec)
    ? { kind: 'accept', content: result.content } : next(), global);
  const stop = id => { void release(id)?.catch(() => ctx.logger.warn('远端取消请求失败')); };
  ctx.on('agent/disposed', ({ agent }) => stop(agent.session.id), { global: true });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') stop(session.id);
  }, { global: true });
  ctx.effect(() => {
    const unregister = ctx.llm.registerAdapter([PROVIDER], adapter);
    return async () => { unregister(); await dispose(); };
  }, 'SSE Agent');
}
