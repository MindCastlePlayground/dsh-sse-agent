import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { register } from './lib/adapter.js';
import { loadCatalog } from './lib/catalog.js';

export const name = 'dsh-sse-agent';
export const inject = ['llm', 'tools', 'agents'];

export async function apply(ctx, config) {
  const catalog = await loadCatalog(config);
  const require = createRequire(process.argv[1]);
  const host = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href);
  register(ctx, catalog, host);
}
