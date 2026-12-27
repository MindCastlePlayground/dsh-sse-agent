// Install a published kit into a fresh, disposable profile through the actual DSH CLI.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startDemo } from '../checks/demo.mjs';

const exec = promisify(execFile);
const kit = resolve(process.argv[2]);
const launch = join(kit, 'scripts/start.mjs');
const target = process.argv.slice(3);
const base = await mkdtemp(join(tmpdir(), 'DSH SSE 新环境 '));
const home = join(base, 'DSH home');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^DSH_|^ELECTRON_RUN_AS_NODE$/i.test(k)));
Object.assign(env, { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost' });
const service = await startDemo();
async function invoke(args, status = 0) {
  let code = 0, stdout;
  try {
    ({ stdout } = await exec(process.execPath, [launch, ...args, ...target, '--json'], {
      env, cwd: base, windowsHide: true, timeout: 300000,
    }));
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    code = error.code;
    stdout = error.stdout;
  }
  const data = JSON.parse(stdout);
  if (code !== status) console.error(data);
  assert.equal(code, status);
  return data;
}

try {
  const before = await invoke(['--inspect']);
  assert.equal(before.home, home);
  assert.equal(before.action, 'install');
  assert.ok(!existsSync(home));
  console.log('Detected', before.target, before.dshVersion, 'without modifying the target');
  const profile = join(base, 'cases.json');
  const cases = {};
  for (const id of ['hello', 'remember', 'isolate', 'recall', 'stream', 'cancel', 'recover']) {
    cases[id] = { prompt: '[SSE:' + id + '] ' + (id === 'recall' ? 'recall' : '{{token}}') };
  }
  await writeFile(profile, JSON.stringify({ apiVersion: 1, cases }));
  const args = ['--connect', '--agent', service.agent, '--adapters', service.dir, '--live'];
  const rejected = await invoke(args, 1);
  assert.equal(rejected.code, 'CHECKS');
  assert.ok(!existsSync(home));
  console.log('Failed service test left the fresh profile untouched');
  const connected = await invoke([...args, '--profile', profile]);
  assert.equal(connected.ok, true);
  assert.equal(connected.enabled, true);
  assert.equal(connected.added, 1);
  assert.equal(connected.installedVersion, before.version);
  assert.equal(connected.checks.length, 8);
  assert.equal(connected.host.length, 4);
  assert.equal(service.cancellations, 1);
  console.log('Core, installation and four isolated DSH turns passed', connected.host.map(r => r.id));
  const manifest = JSON.parse(await readFile(join(connected.profile, 'package.json'), 'utf8'));
  assert.equal(manifest.dsh.profile.bundles.filter(x => x === 'dsh-sse-agent').length, 1);
  assert.ok(manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app'));
  if (before.target === 'desktop') assert.ok(manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-desktop-host'));
  const spec = manifest.dependencies['dsh-sse-agent'];
  assert.match(spec, /^file:/);
  assert.ok(existsSync(resolve(connected.profile, spec.slice(5))));
  const after = await invoke(['--inspect']);
  assert.equal(after.action, 'reuse');
  assert.equal(after.enabled, true);
  console.log('PASS', after.target, after.dshVersion, 'SSE Agent', after.installedVersion, 'durable package, ready for reuse');
  if (before.target === 'desktop') {
    const file = join(connected.profile, 'package.json');
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(x => x !== 'dsh-sse-agent');
    manifest.exampleUserSetting = 'preserve';
    await writeFile(file, JSON.stringify(manifest));
    assert.equal((await invoke(['--inspect'])).action, 'enable');
    const reenabled = await invoke([...args, '--profile', profile]);
    assert.ok(reenabled.enabled);
    assert.equal(reenabled.added, 0);
    assert.equal(reenabled.unchanged, 1);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).exampleUserSetting, 'preserve');
    await writeFile(join(home, 'cordis.patch.yml'), '[{"id":"dsh-sse-agent","disabled":true}]');
    assert.equal((await invoke(['--inspect'], 1)).code, 'PROFILE_OVERRIDE');
    await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([
      { id: 'dsh-sse-agent', config: { adapterDirs: [join(home, 'override')] } },
    ]));
    assert.equal((await invoke(['--inspect'])).destination, join(home, 'override'));
    console.log('PASS existing profile, identical adapter, re-enable, override diagnostics and custom destination');
  }
} finally {
  await service.close();
  await rm(base, { recursive: true, force: true, maxRetries: 5 });
}
