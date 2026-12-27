import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { planDeployment } from '../checks/deploy.mjs';

async function setup(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'dsh-deploy-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = join(base, 'source'), dest = join(base, 'dest');
  await fs.mkdir(join(source, 'lib'), { recursive: true });
  await fs.mkdir(dest);
  await fs.writeFile(join(source, 'demo.agent.mjs'), "export { value } from './lib/dep.mjs';");
  await fs.writeFile(join(source, 'lib', 'dep.mjs'), 'export const value = 42;');
  return { base, source, dest };
}
const read = p => fs.readFile(p, 'utf8');
const code = expected => e => e.code === expected && !e.message.includes('secret');

test('read-only plan, relative dependencies, repeat and rollback', async t => {
  const { source, dest } = await setup(t);
  await fs.writeFile(join(dest, 'user.txt'), 'keep');
  const plan = await planDeployment(source, dest);
  assert.equal(plan.added.length, 2);
  assert.deepEqual(await fs.readdir(dest), ['user.txt']);
  const undo = await plan.apply();
  assert.equal((await import(pathToFileURL(join(dest, 'demo.agent.mjs')).href)).value, 42);
  const repeat = await planDeployment(source, dest);
  assert.deepEqual(repeat.added, []);
  assert.equal(repeat.unchanged.length, 2);
  await (await repeat.apply())();
  await undo();
  assert.equal(await read(join(dest, 'user.txt')), 'keep');
  await assert.rejects(fs.stat(join(dest, 'demo.agent.mjs')), { code: 'ENOENT' });
});

test('conflicts, overlap and missing entries are rejected', async t => {
  const { source, dest, base } = await setup(t);
  await fs.writeFile(join(dest, 'demo.agent.mjs'), 'secret');
  await assert.rejects(planDeployment(source, dest), code('DEPLOY_CONFLICT'));
  await assert.rejects(planDeployment(source, join(source, 'nested')), code('DEPLOY_OVERLAP'));
  await assert.rejects(planDeployment(source, base), code('DEPLOY_OVERLAP'));
  const empty = join(base, 'empty');
  await fs.mkdir(empty);
  await assert.rejects(planDeployment(empty, dest), code('DEPLOY_SOURCE'));
  assert.equal(await read(join(dest, 'demo.agent.mjs')), 'secret');
});

test('concurrent file is never overwritten and earlier additions are recovered', async t => {
  const { source, dest } = await setup(t);
  await fs.writeFile(join(dest, 'user.txt'), 'keep');
  const plan = await planDeployment(source, dest);
  await fs.writeFile(join(dest, 'demo.agent.mjs'), 'concurrent');
  await assert.rejects(plan.apply(), code('DEPLOY_CHANGED'));
  assert.equal(await read(join(dest, 'demo.agent.mjs')), 'concurrent');
  assert.equal(await read(join(dest, 'user.txt')), 'keep');
  await assert.rejects(fs.stat(join(dest, 'lib', 'dep.mjs')), { code: 'ENOENT' });
});

test('rollback preserves modified additions and pre-existing identical files', async t => {
  const { source, dest } = await setup(t);
  await fs.mkdir(join(dest, 'lib'));
  await fs.copyFile(join(source, 'lib', 'dep.mjs'), join(dest, 'lib', 'dep.mjs'));
  const undo = await (await planDeployment(source, dest)).apply();
  await fs.writeFile(join(dest, 'demo.agent.mjs'), 'user edit');
  await undo();
  assert.equal(await read(join(dest, 'demo.agent.mjs')), 'user edit');
  assert.equal(await read(join(dest, 'lib', 'dep.mjs')), 'export const value = 42;');
});

test('rejects links on deployment paths and in source, ignores unrelated destination links', async t => {
  const { source, dest, base } = await setup(t);
  const link = join(dest, 'linked');
  try { await fs.symlink(base, link, 'junction'); }
  catch (e) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) return t.skip('系统不允许创建目录链接'); throw e; }
  await planDeployment(source, dest);
  await fs.symlink(base, join(dest, 'lib'), 'junction');
  await assert.rejects(planDeployment(source, dest), code('DEPLOY_LINK'));
  await fs.unlink(join(dest, 'lib'));
  await fs.unlink(link);
  await fs.symlink(base, join(source, 'linked'), 'junction');
  await assert.rejects(planDeployment(source, dest), code('DEPLOY_LINK'));
});

test('changes to planned source or unchanged files stop installation', async t => {
  const { source, dest } = await setup(t);
  await fs.mkdir(join(dest, 'lib'));
  await fs.copyFile(join(source, 'lib', 'dep.mjs'), join(dest, 'lib', 'dep.mjs'));
  const plan = await planDeployment(source, dest);
  await fs.writeFile(join(dest, 'lib', 'dep.mjs'), 'user edit');
  await assert.rejects(plan.apply(), code('DEPLOY_CHANGED'));
  assert.equal(await read(join(dest, 'lib', 'dep.mjs')), 'user edit');
  await fs.copyFile(join(source, 'lib', 'dep.mjs'), join(dest, 'lib', 'dep.mjs'));
  await fs.writeFile(join(source, 'demo.agent.mjs'), 'changed');
  await assert.rejects(plan.apply(), code('DEPLOY_CHANGED'));
  await assert.rejects(fs.stat(join(dest, 'demo.agent.mjs')), { code: 'ENOENT' });
});

test('entry suffix must be lowercase', async t => {
  const { source, dest } = await setup(t);
  await fs.rename(join(source, 'demo.agent.mjs'), join(source, 'demo.AGENT.mjs'));
  await assert.rejects(planDeployment(source, dest), code('DEPLOY_SOURCE'));
});

test('a project secret in the staging tree is never copied', async t => {
  const { source, dest } = await setup(t);
  await fs.writeFile(join(source, 'lib', '.env.local'), 'secret');
  await assert.rejects(planDeployment(source, dest), code('DEPLOY_PRIVATE'));
  assert.deepEqual(await fs.readdir(dest), []);
});
