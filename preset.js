export const name = 'dsh-sse-agent-preset';
export const inject = ['llm'];

export function apply(ctx) {
  const hasSelection = agent => {
    const state = ctx.get('sessionProjections')?.stateOf?.(agent.session, 'modelSelection');
    return Boolean(state?.pending || state?.lastUsed);
  };
  const route = async () => {
    const [first] = await ctx.llm.listModels('sse-agent');
    if (!first) throw new Error('请先添加 SSE Agent 外挂或通过 DSH_SSE_CONFIG、DSH_SSE_URL 配置服务。');
    return { provider: 'sse-agent', model: first.id };
  };
  ctx.on('agent/created', async ({ agent }) => {
    if (typeof agent.model?.select !== 'function' || hasSelection(agent)) return;
    const selected = await route();
    if (!hasSelection(agent)) agent.model.select(selected);
  });
  // Early 0.2 selects in the request waterfall. Later hosts freeze the model before it runs.
  ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next();
    if (typeof agent.model?.select === 'function' || hasSelection(agent)) return config;
    const { reasoningEffort, ...rest } = config;
    return { ...rest, ...await route() };
  }, { prepend: true });
}
