import { PROVIDER } from './config.js';

const kinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other']);

function remoteTitle(args) {
  const title = typeof args?.description === 'string'
    ? args.description.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 120)
    : '';
  return title ? 'Remote · ' + title : 'Remote event';
}

// These views describe a remote event only. Never expose its raw arguments or
// resolve its paths as local files. Generic cards avoid implying local execution.
export const displayPresentation = {
  presentCall(args) {
    return { card: 'generic', title: remoteTitle(args), kind: kinds.has(args?.kind) ? args.kind : 'other' };
  },
  presentResult(args, result) {
    return { card: 'generic', title: remoteTitle(args), content: result.content };
  },
};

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
