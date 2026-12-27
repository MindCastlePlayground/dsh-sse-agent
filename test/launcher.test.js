import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const launcher = fileURLToPath(new URL('../skills/dsh-sse-connect/' + (windows ? 'Start.cmd' : 'Start.command'), import.meta.url));
let root, home, cwd, runtime, adapters, env;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh launcher 中文 '));
  home = join(root, 'DSH home');
  cwd = join(root, '外部 工作目录');
  adapters = join(root, '外挂 目录');
  const bin = join(root, 'bin');
  const nodeDir = join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin');
  for (const dir of [cwd, adapters, bin, nodeDir]) mkdirSync(dir, { recursive: true });
  runtime = join(nodeDir, windows ? 'node.exe' : 'node');
  try { linkSync(process.execPath, runtime); }
  catch { copyFileSync(process.execPath, runtime); }
  if (!windows) {
    const dirname = ['/usr/bin/dirname', '/bin/dirname'].find(existsSync);
    assert.ok(dirname, 'dirname is required by Start.command');
    symlinkSync(dirname, join(bin, 'dirname'));
  }
  env = {
    PATH: bin, DSH_HOME: home, HOME: root, USERPROFILE: root,
    LOCALAPPDATA: join(root, 'local'), ProgramFiles: join(root, 'programs'),
    TMP: root, TEMP: root, TMPDIR: root, CI: '1', DSH_SSE_NO_PAUSE: '1',
    ...(windows && { SystemRoot: process.env.SystemRoot }),
  };
  writeFileSync(join(adapters, '测试.agent.json'), JSON.stringify({
    apiVersion: 1, agents: [{ id: 'local-test', name: '本机测试',
      url: 'http://127.0.0.1:1/run', protocol: 'agent-v1', history: 'delta' }],
  }));
});

after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function launch(args = [], extra = {}) {
  const options = { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000, windowsHide: true };
  const quote = value => '"' + value + '"';
  const result = windows
    ? spawnSync(join(env.SystemRoot, 'System32', 'cmd.exe'),
      ['/d', '/s', '/c', '"' + [launcher, ...args].map(quote).join(' ') + '"'],
      { ...options, windowsVerbatimArguments: true })
    : spawnSync('/bin/sh', [launcher, ...args], options);
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

test('non-interactive launcher runs the local demo and prints paths and instructions', () => {
  const result = launch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /本机自检通过，共 19 项/);
  assert.ok(result.stdout.includes(launcher));
  assert.ok(result.stdout.includes(join(home, 'sse-agent', 'adapters')));
  assert.match(result.stdout, /SKILL\.md/);
});

test('offline catalog resolves Chinese paths with spaces from an external cwd', () => {
  const result = launch(['--agent', 'local-test', '--adapters', adapters, '--json'], { DSH_SSE_NODE: runtime });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, 'offline');
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.map(row => [row.id, row.ok]), [['catalog', true]]);
  assert.deepEqual(report.skipped, []);
});

test('argument and catalog errors propagate nonzero status', () => {
  const invalid = launch(['--unknown', '--json']);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).code, 'ARGUMENTS');
  const missing = launch(['--agent', 'local-test', '--adapters', join(root, '不存在'), '--json']);
  assert.equal(missing.status, 1, missing.stderr + missing.stdout);
  const report = JSON.parse(missing.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.results[0].id, 'catalog');
  assert.equal(report.results[0].ok, false);
});

test('invalid explicit Node overrides never fall back to the valid runtime', () => {
  for (const override of ['relative-node', join(root, 'missing', windows ? 'node.exe' : 'node')]) {
    const result = launch(['--help'], { DSH_SSE_NODE: override });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_SSE_NODE/);
  }
});

test('automated setup requires an explicit live test and rejects mixed inspection arguments', () => {
  for (const args of [['--connect', '--agent', 'local-test', '--adapters', adapters],
    ['--inspect', '--live'], ['--inspect', '--connect'], ['--connect', '--demo']]) {
    const result = launch([...args, '--json']);
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).code, 'ARGUMENTS');
  }
  assert.ok(!existsSync(join(home, 'profiles')));
  assert.ok(!existsSync(join(home, 'sse-agent')));
});
