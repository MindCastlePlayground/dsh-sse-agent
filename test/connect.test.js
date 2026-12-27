import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { artifact, installationAction } from '../checks/install.mjs';
import { adapterDirectory } from '../checks/connect.mjs';

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), 'sse-kit-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('installation planning reuses enabled bundles and never replaces a checkout or a newer package', () => {
  const choose = state => installationAction(state, '0.4.0');
  const current = { version: '0.4.0', spec: 'file:../../../packages/dsh-sse-agent-0.4.0.tgz' };
  assert.equal(choose({}), 'install');
  assert.equal(choose(current), 'enable');
  assert.equal(choose({ ...current, selected: true }), 'reuse');
  assert.equal(choose({ version: '0.3.1', spec: 'file:../../old/dsh-sse-agent-0.3.1.tgz' }), 'upgrade');
  for (const spec of ['link:../dev', 'file:../dsh-sse-agent-0.12.0.tgz', 'https://example.org/dsh-sse-agent-0.2.0.tgz']) {
    assert.throws(() => choose({ spec }), { code: 'PLUGIN_CONFLICT' });
  }
});

test('adapter destination follows Cordis, JSON config, environment and default precedence', async t => {
  const home = await temp(t);
  const a = join(home, 'a'), b = join(home, 'b'), c = join(home, 'c');
  const file = join(home, 'config.json');
  await writeFile(file, JSON.stringify({ adapterDirs: [b] }));
  const env = { DSH_SSE_CONFIG: file, DSH_SSE_ADAPTERS: [a, c].join(delimiter) };
  assert.equal(adapterDirectory(home, env, { adapterDirs: [c] }), c);
  assert.equal(adapterDirectory(home, env), b);
  assert.equal(adapterDirectory(home, env, { agents: [] }), a);
  assert.equal(adapterDirectory(home, {}), join(home, 'sse-agent', 'adapters'));
  for (const adapterDirs of [[], ['relative'], [a, 'relative']]) {
    assert.throws(() => adapterDirectory(home, env, { adapterDirs }), { code: 'ADAPTERS' });
  }
});

test('a damaged or incomplete downloaded kit cannot be installed', async t => {
  const kit = await temp(t);
  const file = join(kit, 'dsh-sse-agent-0.4.0.tgz');
  const data = Buffer.from('test package');
  await mkdir(join(kit, 'scripts'));
  await writeFile(file, data);
  await assert.rejects(artifact(kit, '0.4.0'), { code: 'ARCHIVE' });
  await writeFile(join(kit, 'scripts/plugin.sha256'), createHash('sha256').update(data).digest('hex') + '\n');
  assert.deepEqual((await artifact(kit, '0.4.0')).data, data);
  await writeFile(file, 'changed');
  await assert.rejects(artifact(kit, '0.4.0'), { code: 'ARCHIVE' });
});
