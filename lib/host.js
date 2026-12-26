import { PROVIDER } from './config.js';

// The display tool belongs to the current model step. It must never be offered to unrelated models.
export function registerDisplay(ctx, tool) {
  if (typeof ctx.tools.include === 'function') {
    const visible = scope => scope?.model?.current?.()?.provider === PROVIDER;
    return ctx.tools.include({
      get: (name, scope) => name === tool.name && visible(scope) ? tool : undefined,
      getAll: scope => visible(scope) ? [tool] : [],
    });
  }
  if (typeof ctx.tools.resolve === 'function') {
    return ctx.tools.register(tool, { when: ({ modelSelection }) => modelSelection?.provider === PROVIDER });
  }
  // In early 0.2 the registry executes by name and the prompt still carries mutable tool schemas.
  ctx.tools.register(tool);
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next();
    if (!Array.isArray(result.tools)) return result;
    return { ...result, tools: result.tools.filter(schema => schema.name !== tool.name) };
  }, { global: true });
}
