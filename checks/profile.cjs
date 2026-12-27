// Run with the selected DSH runtime so Desktop can resolve packages inside app.asar.
const { createRequire } = require('node:module');
const { existsSync, mkdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const [root, profile, action] = process.argv.slice(2);
const manifest = join(root, 'package.json');
const load = createRequire(manifest);
const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
const name = 'dsh-sse-agent';

async function main() {
  if (pkg.name !== '@deepseek-ai/dsh' || !/^0\.[234]\.\d+(?:[-+].*)?$/.test(pkg.version)) throw Error();
  const boot = load('@deepseek-ai/dsh-app-boot');
  const dir = boot.resolveProfileDir(profile);
  if (resolve(dir) !== resolve(process.env.DSH_HOME, 'profiles', profile)) throw Error();
  if (action === 'inspect' || action === 'verify') {
    // Compose the two relevant rows with the same user layers as the host.
    // Never send raw Cordis configuration or credentials to the parent.
    const patch = 'cordis.patch.yml';
    const base = action === 'inspect' ? join(__dirname, '..') : join(dir, 'node_modules', name);
    const files = [join(base, patch), join(dir, patch), join(process.env.DSH_HOME, patch)];
    const rows = boot.composeEntries(files.filter(existsSync).map(f => boot.loadOverlayPatches('dsh', f)));
    const route = rows.find(row => row.id === name && row.name === name);
    const preset = rows.find(row => row.id === 'preset-sse-agent' && row.config?.id === 'sse-agent');
    const disabled = !route || route.disabled === true || !preset || preset.disabled === true;
    const config = route?.config ?? {};
    console.log(JSON.stringify({
      version: pkg.version, cli: existsSync(process.env.SSE_CONNECT_CLI), disabled,
      dirs: config.adapterDirs, inline: config.agents !== undefined,
      conflict: Array.isArray(config.agents) && config.agents.some(a => a?.id === process.env.SSE_CONNECT_AGENT),
    }));
    return;
  }
  const { withFileLock } = load('@deepseek-ai/dsh-atomic-write');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'package.json');
  await withFileLock(file, async () => {
    if (action === 'initialize' && profile === 'desktop' && process.versions.electron) {
      if (existsSync(file)) return;
      const { PROFILE_TEMPLATES } = load('@deepseek-ai/dsh-official-bundles');
      boot.initProfile(dir, [...PROFILE_TEMPLATES.web.bundles, '@deepseek-ai/dsh-desktop-host']);
      return;
    }
    if (action !== 'enable') throw Error();
    const current = boot.readProfileManifest('dsh', dir);
    const layers = current.dsh?.profile?.bundles;
    if (!Array.isArray(layers) || !current.dependencies?.[name]) throw Error();
    if (!layers.includes(name)) boot.writeProfileBundles(dir, current, [...layers, name]);
  }, { waitMs: 15000 });
}
main().catch(() => { process.exitCode = 1; });
