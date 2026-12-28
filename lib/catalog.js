import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extension, json, object, required, routes, settings } from './config.js';
import { agentV1, mapped, project } from './mapping.js';
import { openaiChat, openaiResponses } from './openai.js';
import { agUI, a2a } from './agents.js';
import { anthropic } from './anthropic.js';
import { parseSSE } from './sse.js';
import { userText } from './input.js';

const suffix = /\.agent\.(?:mjs|json)$/;
export const apiVersion = 1;
export const protocols = Object.freeze({
  'agent-v1': agentV1, mapped, 'ag-ui': agUI, a2a,
  'openai-chat': openaiChat, 'openai-responses': openaiResponses, anthropic,
});
const binding = Symbol('adapter binding');

async function files(config, env) {
  const explicit = config.adapterDirs ?? env.DSH_SSE_ADAPTERS?.split(delimiter);
  const dirs = explicit ?? [join(env.DSH_HOME || join(homedir(), '.dsh'), 'sse-agent', 'adapters')];
  if (!Array.isArray(dirs)) throw new Error('adapterDirs 应为绝对路径数组');
  const found = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw new Error('外挂目录需要本机绝对路径');
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) {
      if (!explicit && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of entries.filter(f => f.isFile() && suffix.test(f.name)).map(f => f.name).sort()) {
      found.push(join(dir, name));
    }
  }
  return found;
}

function define(registry, name, fn, kind) {
  required(name, kind + ' 名称');
  if (registry.has(name)) throw new Error(kind + ' 重复：' + name);
  if (typeof fn !== 'function') throw new Error(kind + ' 必须是函数：' + name);
  registry.set(name, fn);
}

// Registration and binding are separate: an agent may refer to a protocol supplied by a later file.
export async function loadCatalog(config = {}, env = process.env) {
  const options = settings(config, env);
  if (!Array.isArray(options.agents)) throw new Error('agents 应为数组');
  const entries = [...options.agents];
  const factories = new Map(Object.entries(protocols));
  const checks = new Map();
  const decorators = new Map();
  const additions = new Map();
  function extend(id, names) {
    required(id, '扩展目标 Agent id');
    if (!Array.isArray(names) || !names.length) throw new Error('extend 需要非空的装饰器名称数组');
    additions.set(id, [...(additions.get(id) ?? []), ...names]);
  }
  const api = Object.freeze({
    apiVersion, builtins: protocols, project, parseSSE, userText,
    protocol(name, factory, validate) {
      define(factories, name, factory, '协议');
      if (validate !== undefined) define(checks, name, validate, '配置检查');
    },
    decorate: (name, wrap) => define(decorators, name, wrap, '装饰器'),
    extend,
    agent: entry => { entries.push(entry); },
  });
  for (const file of await files(options, env)) {
    try {
      const manifest = file.endsWith('.json');
      const addon = manifest ? json((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''), '外挂') :
        await import(pathToFileURL(file).href);
      if (addon?.apiVersion !== apiVersion) throw new Error('需要 apiVersion 为 ' + apiVersion);
      if (manifest) {
        if (addon.agents === undefined && addon.extend === undefined) throw new Error('外挂需要 agents 或 extend');
        if (!Array.isArray(addon.agents ?? []) || !object(addon.extend ?? {})) throw new Error('外挂需要 agents 数组或 extend 对象');
        const agents = addon.agents ?? [];
        if (agents.some(agent => !object(agent) || agent.module !== undefined)) {
          throw new Error('JSON 外挂只支持声明式 Agent，代码请用 .agent.mjs 注册');
        }
        entries.push(...agents);
        for (const [id, names] of Object.entries(addon.extend ?? {})) extend(id, names);
      } else {
        if (typeof addon.register !== 'function') throw new Error('缺少 register(api) 函数');
        await addon.register(api);
      }
    } catch (error) {
      throw new Error('无法加载 SSE 外挂 ' + file + '，' + error.message, { cause: error });
    }
  }
  for (const [id, names] of additions) {
    const i = entries.findIndex(entry => entry?.id === id);
    if (i === -1) throw new Error('找不到要扩展的 SSE Agent：' + id);
    const entry = entries[i];
    if (!Array.isArray(entry.use ?? [])) throw new Error('use 应为字符串数组');
    entries[i] = { ...entry, use: [...(entry.use ?? []), ...names] };
  }
  const catalog = routes({ agents: entries });
  for (const route of catalog.values()) {
    const factory = factories.get(route.protocol);
    if (!factory && !route.module) throw new Error('找不到 SSE 协议：' + route.protocol + ' (' + route.id + ')');
    await checks.get(route.protocol)?.(route);
    const wrappers = (route.use ?? []).map(name => {
      if (!decorators.has(name)) throw new Error('找不到 SSE 装饰器：' + name + ' (' + route.id + ')');
      return decorators.get(name);
    });
    Object.defineProperty(route, binding, { value: { factory, decorators: wrappers } });
  }
  return catalog;
}

// Executable factories belong to this catalog, never to JSON. Each invocation gets new per-run state.
export async function createCodec(route) {
  const plugin = await extension(route);
  const adapter = route[binding];
  const base = adapter?.factory ?? (Object.hasOwn(protocols, route.protocol) ? protocols[route.protocol] : undefined);
  const factory = route.module ? plugin.createCodec : base;
  if (typeof factory !== 'function') throw new Error('没有可用的 SSE 协议适配器：' + route.protocol);
  if (route.use?.length && !adapter) throw new Error('带 use 的 Agent 需要通过 loadCatalog 加载');
  let codec = await factory(route, route.module ? base : undefined);
  for (const decorate of adapter?.decorators ?? []) codec = await decorate(codec, route);
  if (!object(codec) || (codec.stream !== undefined ? typeof codec.stream !== 'function' :
      typeof codec.request !== 'function' || typeof codec.decode !== 'function')) {
    throw new Error('协议模块应返回 request 和 decode 方法，或 stream 方法');
  }
  return codec;
}
