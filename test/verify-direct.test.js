import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDirectHistory } from '../checks/session.mjs';

const turn = (cursor, user, assistant) => ({ cursor, text: [
  { role: 'user', text: user }, { role: 'assistant', text: assistant },
] });
const evidence = () => new Map([
  ['remember', turn('a', ' remember\n', 'one two')],
  ['isolate', turn('b', 'other', 'isolated')],
  ['recall', turn('a', 'recall', 'one two')],
]);
const route = { delivery: 'direct' };
function reader(data, calls) {
  return async (_route, id) => {
    calls.push(id);
    if (id === 'a') return [...data.get('remember').text, ...data.get('recall').text];
    if (id === 'b') return data.get('isolate').text;
    throw Error('unexpected id');
  };
}

test('direct history reads each native session once and preserves exact text and order', async () => {
  const data = evidence(), calls = [];
  await verifyDirectHistory(route, data, undefined, reader(data, calls));
  assert.deepEqual(calls, ['a', 'b']);
  for (const change of [
    history => history[0].text = history[0].text.trim(),
    history => history.reverse(),
    history => history.push({ role: 'assistant', text: 'extra' }),
    history => history[1].role = 'user',
    history => history[1].text = 'one',
  ]) {
    const read = async (_route, id) => {
      const history = structuredClone(id === 'a' ? [...data.get('remember').text, ...data.get('recall').text] : data.get('isolate').text);
      if (id === 'a') change(history);
      return history;
    };
    await assert.rejects(verifyDirectHistory(route, data, undefined, read), /DIRECT_HISTORY/);
  }
});

test('direct verification rejects missing evidence, changed cursors and absent readers', async () => {
  let calls = 0;
  const read = async () => { calls++; throw Object.assign(Error('private response'), { code: 'NO_SESSION_READER' }); };
  await assert.rejects(verifyDirectHistory({}, evidence(), undefined, read), /DIRECT_ROUTE/);
  await assert.rejects(verifyDirectHistory(route, new Map(), undefined, read), /DIRECT_ID/);
  const resumed = evidence();
  resumed.get('recall').cursor = 'c';
  await assert.rejects(verifyDirectHistory(route, resumed, undefined, read), /DIRECT_RESUME/);
  const isolated = evidence();
  isolated.get('isolate').cursor = 'a';
  await assert.rejects(verifyDirectHistory(route, isolated, undefined, read), /DIRECT_ISOLATION/);
  const missing = evidence();
  missing.get('remember').text = [];
  await assert.rejects(verifyDirectHistory(route, missing, undefined, read), /DIRECT_EVIDENCE/);
  assert.equal(calls, 0);
  await assert.rejects(verifyDirectHistory(route, evidence(), undefined, read), error =>
    error.message === 'DIRECT_READER' && !String(error).includes('private response'));
  assert.equal(calls, 2);
  await assert.rejects(verifyDirectHistory(route, evidence(), undefined, async () => { throw Error('private'); }), /DIRECT_READ/);
});

test('verify-direct requires a live core or full suite', async () => {
  const cli = fileURLToPath(new URL('../checks/agent.mjs', import.meta.url));
  const exec = promisify(execFile);
  for (const args of [
    ['--demo'], ['--agent', 'test'], ['--agent', 'test', '--live', '--suite', 'smoke'],
    ['--agent', 'test', '--replay', 'unused', '--expect', 'unused'],
  ]) {
    await assert.rejects(exec(process.execPath, [cli, ...args, '--verify-direct', '--json']), error =>
      error.code === 2 && JSON.parse(error.stdout).code === 'ARGUMENTS');
  }
});

test('verify-direct refuses an unreadable agent before sending a prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sse-direct-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.agent.json');
  const cli = fileURLToPath(new URL('../checks/agent.mjs', import.meta.url));
  const exec = promisify(execFile);
  for (const [delivery, code] of [[undefined, 'DIRECT_ROUTE'], ['direct', 'DIRECT_READER']]) {
    await writeFile(file, JSON.stringify({ apiVersion: 1, agents: [
      { id: 'test', url: 'https://agent.invalid', tokenEnv: 'DSH_MISSING_TEST_TOKEN', delivery },
    ] }));
    await assert.rejects(exec(process.execPath, [cli, '--agent', 'test', '--adapters', dir,
      '--live', '--verify-direct', '--json']), error => {
      const rows = JSON.parse(error.stdout).results;
      return error.code === 1 && rows.length === 1 && rows[0].id === 'direct' && rows[0].code === code;
    });
  }
});
