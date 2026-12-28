import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const PROVIDER = 'sse-agent';
export const DISPLAY = 'sse_remote_event';

export function object(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}
export function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少或无效的 ' + label);
  return value;
}
export function json(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(label + ' 不是有效 JSON'); }
}
export function endpoint(value, base) {
  let url;
  try { url = new URL(required(value, 'URL'), base); }
  catch { throw new Error('SSE 地址无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('请使用不含用户信息和片段的 HTTP(S) 地址');
  }
  if (base && url.origin !== new URL(base).origin) throw new Error('拒绝向其他源发送 SSE 会话或凭据');
  return url;
}

export function settings(config, env) {
  if (config.agents !== undefined) return config;
  if (env.DSH_SSE_CONFIG) {
    if (!isAbsolute(env.DSH_SSE_CONFIG)) throw new Error('DSH_SSE_CONFIG 需要绝对路径');
    const file = readFileSync(env.DSH_SSE_CONFIG, 'utf8').replace(/^\uFEFF/, '');
    const data = json(file, 'DSH_SSE_CONFIG');
    if (!object(data) || (data.agents === undefined && data.adapterDirs === undefined)) {
      throw new Error('DSH_SSE_CONFIG 需要 agents 或 adapterDirs');
    }
    return { agents: [], ...data, ...config };
  }
  if (!env.DSH_SSE_URL) return { ...config, agents: [] };
  return { ...config, agents: [{ id: 'default', name: 'SSE Agent', url: env.DSH_SSE_URL,
    protocol: env.DSH_SSE_PROTOCOL, model: env.DSH_SSE_MODEL,
    tokenEnv: env.DSH_SSE_TOKEN ? 'DSH_SSE_TOKEN' : undefined }] };
}

export function routes(config = {}, env = process.env) {
  const entries = settings(config, env).agents;
  if (!Array.isArray(entries)) throw new Error('agents 应为数组');
  const all = new Map();
  for (const entry of entries) {
    const id = required(entry?.id, 'agent.id');
    if (all.has(id)) throw new Error('SSE Agent id 重复：' + id);
    const url = endpoint(entry.url).href;
    const protocol = required(entry.protocol ?? 'agent-v1', 'protocol');
    const direct = entry.delivery === 'direct';
    if (entry.delivery !== undefined && !direct) throw new Error('delivery 仅支持 direct');
    const history = entry.history ?? (direct ? 'delta' : 'full');
    if (!['full', 'delta'].includes(history)) throw new Error('history 仅支持 full / delta');
    if (direct && (history !== 'delta' || entry.includeContext === true)) {
      throw new Error('direct 只提交本轮输入，不允许 full 或 includeContext');
    }
    if (direct && ['openai-chat', 'openai-responses', 'anthropic'].includes(protocol)) {
      throw new Error('direct 需要能保存会话并返回 session 事件的 Agent 接口');
    }
    if (direct && entry.workspace !== undefined && entry.workspace !== 'session') throw new Error('workspace 仅支持 session');
    if (!['record', 'card', 'error'].includes(entry.unknown ?? 'record')) throw new Error('unknown 仅支持 record / card / error');
    for (const key of ['timeoutMs', 'contextWindow', 'maxEventBytes', 'defaultMaxTokens']) {
      if (entry[key] !== undefined && (!Number.isSafeInteger(entry[key]) || entry[key] <= 0)) {
        throw new Error(key + ' 应为正整数');
      }
    }
    for (const key of ['allowTools', 'efforts', 'use']) {
      const list = entry[key] ?? [];
      if (!Array.isArray(list) || list.some(x => typeof x !== 'string' || !x.trim()) || new Set(list).size !== list.length) {
        throw new Error(key + ' 应为无重复的字符串数组');
      }
    }
    if (entry.module && !isAbsolute(entry.module)) throw new Error('协议模块需要本机绝对路径');
    if (entry.timeoutMs > 2147483647) throw new Error('timeoutMs 超过系统定时器范围');
    for (const key of ['replyUrl', 'cancelUrl']) if (entry[key]) endpoint(entry[key], url);
    if (entry.headerEnv !== undefined && !object(entry.headerEnv)) throw new Error('headerEnv 应为请求头与环境变量名的映射');
    if (entry.tokenEnv !== undefined) required(entry.tokenEnv, 'tokenEnv');
    if (entry.model !== undefined) required(entry.model, 'model');
    if (['openai-chat', 'openai-responses', 'anthropic'].includes(protocol)) required(entry.model, protocol + ' model');
    const info = { provider: PROVIDER, id, name: required(entry.name ?? id, 'name'),
      inputModalities: entry.images === true ? ['text', 'image'] : ['text'] };
    if (entry.description !== undefined) info.description = required(entry.description, 'description');
    if (entry.contextWindow) info.context = { contextWindow: entry.contextWindow };
    if (entry.defaultMaxTokens) info.defaultMaxTokens = entry.defaultMaxTokens;
    if (entry.efforts?.length) info.reasoning = { efforts: entry.efforts.map(e => ({ id: e, name: e })) };
    if (entry.defaultEffort !== undefined) {
      if (!entry.efforts?.includes(entry.defaultEffort)) throw new Error('defaultEffort 必须是已声明的推理强度');
      info.reasoning.defaultEffort = entry.defaultEffort;
    }
    // Bind opaque replay identifiers to a specific deployment, not just its display id.
    const identity = [id, url, protocol, entry.model, entry.module, entry.scope];
    if (entry.use?.length) identity.push(entry.use);
    if (direct) identity.push({ delivery: 'direct', workspace: entry.workspace });
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    all.set(id, { ...entry, id, url, protocol, history, key, info, allowTools: entry.allowTools ?? [] });
  }
  return all;
}

export async function extension(route) {
  if (!route.module) return {};
  return import(pathToFileURL(route.module).href);
}
