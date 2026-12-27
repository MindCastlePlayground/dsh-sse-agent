import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const messages = {
  DEPLOY_SOURCE: '外挂目录无效或缺少入口', DEPLOY_OVERLAP: '源目录与目标目录不能互相包含',
  DEPLOY_PRIVATE: '交付目录中包含项目或凭据文件，请仅交付外挂和运行依赖',
  DEPLOY_LINK: '目录包含链接或不支持的文件', DEPLOY_CONFLICT: '目标文件内容冲突',
  DEPLOY_IO: '无法完成外挂安装', DEPLOY_CHANGED: '安装文件已变化，请重新计划',
  DEPLOY_ROLLBACK: '部分新增文件无法回收，请检查目标目录',
};
function fail(code) { return Object.assign(new Error(messages[code]), { code }); }
function safe(error) { return Object.hasOwn(messages, error?.code) ? error : fail('DEPLOY_IO'); }
const hash = data => createHash('sha256').update(data).digest('hex');
const entry = name => /\.agent\.(json|mjs)$/.test(name);
const inside = (a, b) => { const r = path.relative(a, b); return r === '' || (!r.startsWith(`..${path.sep}`) && r !== '..' && !path.isAbsolute(r)); };
async function stat(p) { try { return await fs.lstat(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function canonical(p) {
  const s = await stat(p);
  if (s) { if (s.isSymbolicLink()) throw fail('DEPLOY_LINK'); return fs.realpath(p); }
  const parent = path.dirname(p);
  if (parent === p) throw fail('DEPLOY_IO');
  return path.join(await canonical(parent), path.basename(p));
}
async function scan(root) {
  const files = new Map();
  async function visit(dir, rel) {
    const s = await stat(dir);
    if (!s) return;
    if (!s.isDirectory() || s.isSymbolicLink()) throw fail('DEPLOY_LINK');
    await checkDirectory(dir);
    for (const name of (await fs.readdir(dir)).sort()) {
      if (/^(?:\.git|\.env(?:\..*)?|\.npmrc|\.ssh|\.aws)$/i.test(name)) throw fail('DEPLOY_PRIVATE');
      const p = path.join(dir, name), r = path.join(rel, name), item = await stat(p);
      if (!item || item.isSymbolicLink()) throw fail('DEPLOY_LINK');
      if (item.isDirectory()) await visit(p, r);
      else if (item.isFile()) files.set(r, await fs.readFile(p));
      else throw fail('DEPLOY_LINK');
    }
  }
  await visit(root, '');
  return files;
}
async function checkDirectory(p) {
  const s = await stat(p);
  if (!s || !s.isDirectory() || s.isSymbolicLink()) throw fail('DEPLOY_LINK');
  if (path.relative(p, await fs.realpath(p)) !== '') throw fail('DEPLOY_LINK');
}
async function ensureDirectory(p) {
  const s = await stat(p);
  if (s) { await checkDirectory(p); return; }
  const parent = path.dirname(p);
  if (parent === p) throw fail('DEPLOY_IO');
  await ensureDirectory(parent);
  try { await fs.mkdir(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  await checkDirectory(p);
}
async function checkParents(root, relative) {
  await checkDirectory(root);
  const parts = path.dirname(relative).split(path.sep).filter(x => x !== '.');
  let p = root;
  for (const part of parts) { p = path.join(p, part); await checkDirectory(p); }
  if (!inside(root, await fs.realpath(p))) throw fail('DEPLOY_LINK');
}
async function targetFile(root, relative) {
  let p = root;
  for (const part of path.dirname(relative).split(path.sep).filter(x => x !== '.')) {
    const s = await stat(p);
    if (!s) return null;
    if (s.isSymbolicLink()) throw fail('DEPLOY_LINK');
    if (!s.isDirectory()) throw fail('DEPLOY_CONFLICT');
    await checkDirectory(p);
    p = path.join(p, part);
  }
  const parent = await stat(p);
  if (!parent) return null;
  await checkDirectory(p);
  p = path.join(p, path.basename(relative));
  const s = await stat(p);
  if (!s) return null;
  if (s.isSymbolicLink()) throw fail('DEPLOY_LINK');
  if (!s.isFile()) throw fail('DEPLOY_CONFLICT');
  return fs.readFile(p);
}
const identity = s => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

export async function planDeployment(source, destination) {
  try {
    if (typeof source !== 'string' || !source || typeof destination !== 'string' || !destination) throw fail('DEPLOY_SOURCE');
    const src = await canonical(path.resolve(source)), dest = await canonical(path.resolve(destination));
    if (inside(src, dest) || inside(dest, src)) throw fail('DEPLOY_OVERLAP');
    const sourceStat = await stat(src);
    if (!sourceStat?.isDirectory()) throw fail('DEPLOY_SOURCE');
    const files = await scan(src);
    if (![...files.keys()].some(r => !r.includes(path.sep) && entry(r))) throw fail('DEPLOY_SOURCE');
    const added = [], unchanged = [];
    for (const [r, data] of files) {
      const existing = await targetFile(dest, r);
      if (existing) {
        if (!data.equals(existing)) throw fail('DEPLOY_CONFLICT');
        unchanged.push(r);
      } else {
        added.push(r);
      }
    }
    const order = [...added].sort((a, b) => Number(!a.includes(path.sep) && entry(a)) - Number(!b.includes(path.sep) && entry(b)) || a.localeCompare(b));
    return { added: [...added], unchanged: [...unchanged], async apply() {
      const owned = [];
      async function rollback() {
        let failed = false;
        for (const item of [...owned].reverse()) {
          try {
            await checkParents(dest, item.r);
            const p = path.join(dest, item.r), s = await stat(p);
            if (s?.isFile() && !s.isSymbolicLink() && identity(s) === item.identity && hash(await fs.readFile(p)) === item.hash) await fs.unlink(p);
          } catch (e) { if (e.code !== 'ENOENT') failed = true; }
        }
        owned.length = 0;
        if (failed) throw fail('DEPLOY_ROLLBACK');
      }
      try {
        const current = await scan(src);
        if (current.size !== files.size || [...files].some(([r, data]) => !current.get(r)?.equals(data))) throw fail('DEPLOY_CHANGED');
        for (const r of unchanged) {
          const data = await targetFile(dest, r);
          if (!data?.equals(files.get(r))) throw fail('DEPLOY_CHANGED');
        }
        for (const r of order) {
          const p = path.join(dest, r);
          await ensureDirectory(path.dirname(p));
          await checkParents(dest, r);
          let handle;
          try { handle = await fs.open(p, 'wx+', 0o600); }
          catch (e) { if (e.code === 'EEXIST') throw fail('DEPLOY_CHANGED'); throw e; }
          try {
            await handle.writeFile(files.get(r));
            const s = await handle.stat();
            owned.push({ r, identity: identity(s), hash: hash(files.get(r)) });
          } catch (e) {
            // Recover a partial write only when it is a prefix of our data.
            try {
              const s = await handle.stat();
              const expected = files.get(r);
              if (s.size > expected.length) throw fail('DEPLOY_ROLLBACK');
              const data = Buffer.alloc(s.size);
              const { bytesRead } = await handle.read(data, 0, data.length, 0);
              if (bytesRead !== data.length || !data.equals(expected.subarray(0, data.length))) throw fail('DEPLOY_ROLLBACK');
              owned.push({ r, identity: identity(s), hash: hash(data) });
            } catch { throw fail('DEPLOY_ROLLBACK'); }
            throw e;
          } finally { await handle.close(); }
        }
        return rollback;
      } catch (e) { await rollback(); throw safe(e); }
    } };
  } catch (e) { throw safe(e); }
}
