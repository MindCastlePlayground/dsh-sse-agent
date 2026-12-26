import { settings } from '../lib/config.js';
import { loadCatalog } from '../lib/sdk.js';

// A staged directory or config must not pull in the user's unrelated installed adapters.
export async function loadTarget({ dirs, config, agent }, env = process.env) {
  let options = {};
  if (dirs.length || config) {
    options = config ? settings({}, { DSH_SSE_CONFIG: config }) : { agents: [] };
    options.adapterDirs = dirs.length ? dirs : (options.adapterDirs ?? []);
  }
  return (await loadCatalog(options, env)).get(agent);
}
