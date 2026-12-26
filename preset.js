export const name = 'dsh-sse-agent-preset';
export const inject = ['llm'];

export function apply(ctx) {
  const selection = agent => ctx.get('sessionProjections')?.stateOf(agent.session, 'modelSelection');
  const route = async () => {
    const [first] = await ctx.llm.listModels('sse-agent');
    if (!first) throw new Error('请先通过 DSH_SSE_CONFIG 或 DSH_SSE_URL 配置 SSE Agent。');
    return { provider: 'sse-agent', model: first.id };
  };
  ctx.on('agent/created', async ({ agent }) => {
    const saved = selection(agent);
    if (agent.model?.select && !saved?.pending && !saved?.lastUsed) agent.model.select(await route());
  });
  // 0.3 resolves the initial selection in the request waterfall.
  ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next();
    const saved = selection(agent);
    if (agent.model?.select || saved?.pending || saved?.lastUsed) return config;
    const { reasoningEffort, ...rest } = config;
    return { ...rest, ...await route() };
  }, { prepend: true });
}
