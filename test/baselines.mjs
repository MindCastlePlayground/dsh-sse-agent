import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const suite = fileURLToPath(new URL('./host.mjs', import.meta.url));
const root = process.env.DSH_BASELINES_DIR ? resolve(process.env.DSH_BASELINES_DIR)
  : fileURLToPath(new URL('../../../.local/dsh-baselines/', import.meta.url));
const runner = process.platform === 'win32'
  ? join(root, 'runtime/node_modules/node-win-x64/bin/node.exe') : process.execPath;
const versions = (await readdir(root, { withFileTypes: true }))
  .filter(d => d.isDirectory() && /^0\.[234]\.\d+(?:-[\w.-]+)?$/.test(d.name))
  .map(d => d.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
for (const line of ['0.2.', '0.3.', '0.4.']) {
  if (!versions.some(v => v.startsWith(line))) throw new Error('缺少 DSH ' + line + 'x 基线，目录为 ' + root);
}

const unpacked = process.argv[2] && await mkdtemp(join(tmpdir(), 'sse-agent-package-'));
const failed = [];
try {
  if (unpacked) {
    execFileSync('tar', ['-xf', resolve(process.argv[2]), '-C', unpacked], { windowsHide: true });
  }
  for (const version of versions) {
    console.log('\nTesting DSH', version);
    const base = join(root, version, 'node_modules/@deepseek-ai');
    for (const part of ['dsh', 'dsh-app-boot', 'dsh-llm', 'dsh-tools', 'dsh-agent-loop']) {
      const file = join(base, part, 'package.json');
      const pkg = JSON.parse(await readFile(file, 'utf8'));
      if (pkg.name !== '@deepseek-ai/' + part || pkg.version !== version) throw new Error('基线版本不一致：' + file);
    }
    const args = [suite, join(base, 'dsh/lib/bin.js')];
    if (unpacked) args.push(join(unpacked, 'package'));
    const result = spawnSync(runner, args, { windowsHide: true, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) failed.push(version);
  }
  console.log('\nDSH baselines passed ' + (versions.length - failed.length) + '/' + versions.length);
  if (failed.length) throw new Error('未通过：' + failed.join(', '));
} finally {
  if (unpacked) await rm(unpacked, { recursive: true, force: true, maxRetries: 4 });
}
