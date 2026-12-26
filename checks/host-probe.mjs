import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCodec } from '../lib/sdk.js';
import { loadTarget } from './target.mjs';

// This module is loaded both as a disposable adapter and as a disposable Host plugin.
export const apiVersion = 1;
export const name = 'sse-host-check';
export const inject = ['agents', 'sessionController', 'llm'];

const data = () => readFile(process.env.SSE_HOST_DATA, 'utf8').then(JSON.parse);
const blocked = () => new Error('验证期间禁止执行工具或响应交互请求');
const forbidden = new Set(['tool.call', 'tool.request', 'permission', 'question']);
function check(event) {
  if (!event || forbidden.has(event.type)) throw blocked();
  return event;
}
function guarded(codec) {
  const result = Object.create(codec);
  if (codec.decode) result.decode = async (...args) => (await codec.decode(...args)).map(check);
  if (codec.end) result.end = async (...args) => (await codec.end(...args)).map(check);
  if (codec.stream) result.stream = async function* (input, api) {
    for await (const event of await codec.stream({ ...input, tools: [] }, api)) yield check(event);
  };
  if (codec.request) result.request = (input, ...args) => codec.request({ ...input, tools: [] }, ...args);
  if (codec.extensions) result.extensions = Object.fromEntries(Object.entries(codec.extensions).map(([key, fn]) =>
    [key, async (value, context) => (await fn(value, { ...context, reply() { throw blocked(); } })).map(check)]));
  return result;
}

export async function register(api) {
  const input = await data();
  const env = { ...process.env };
  delete env.DSH_SSE_CONFIG;
  delete env.DSH_SSE_ADAPTERS;
  delete env.DSH_HOME;
  if (process.env.SSE_HOST_ORIGINAL_URL) env.DSH_SSE_URL = process.env.SSE_HOST_ORIGINAL_URL;
  if (input.originalConfig) env.DSH_SSE_CONFIG = input.originalConfig;
  if (input.originalAdapters) env.DSH_SSE_ADAPTERS = input.originalAdapters;
  if (input.originalHome) env.DSH_HOME = input.originalHome;
  const route = await loadTarget(input, env);
  if (!route) throw new Error('找不到待验证路由');
  api.protocol('host-check-codec', async () => guarded(await createCodec(route)));
  // Keep transport settings and credentials by reference. The original codec owns its bindings.
  const { module, use, allowTools, protocol, info, key, replyUrl, ...settings } = route;
  api.agent({ ...settings, name: info.name, protocol: 'host-check-codec', allowTools: [] });
}

export function apply(ctx) {
  ctx.effect(() => {
    void run(ctx).then(() => process.exit(0), () => process.exit(1));
  });
}

async function run(ctx) {
  const input = await data();
  const sessions = new Map();
  // Allow the preset and provider to finish mounting before issuing commands.
  await sleep(1200);
  const commands = ctx.sessionController.commands;
  let index = 0;
  let stage = 'session';
  try {
    for (const item of input.cases) {
      const started = Date.now();
      stage = 'session';
      let agent = sessions.get(item.session);
      if (!agent) {
        const { sessionId } = await commands.create({ cwd: process.env.SSE_HOST_WORK, agentPreset: 'sse-agent' });
        await commands.selectModel({ sessionId, provider: 'sse-agent', model: input.agent });
        agent = ctx.agents.get(sessionId);
        if (!agent) throw new Error('会话不可用');
        sessions.set(item.session, agent);
      }
      const sessionId = agent.session.id;
      const offset = agent.session.snapshotEvents().length;
      const requestId = randomUUID();
      stage = 'prompt';
      await commands.prompt({ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: item.prompt }] },
        { kind: 'user', rpcId: requestId });
      stage = 'timeout';
      let events;
      while (Date.now() - started < input.timeoutMs) {
        const recent = agent.session.snapshotEvents().slice(offset);
        const user = recent.findIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'user' &&
          e.data.source.rpcId === requestId);
        if (user >= 0) {
          const turn = recent.slice(user);
          const end = turn.find(e => e.type === 'turn/end');
          if (end) { events = turn.slice(0, turn.indexOf(end) + 1); break; }
        }
        await sleep(100);
      }
      if (!events) throw new Error('超时');
      stage = 'completion';
      const end = events.at(-1);
      if (end?.data?.reason?.kind !== 'completed') throw new Error('对话未完成');
      stage = 'model';
      const message = events.findLast(e => e.type === 'assistant/message')?.data?.message;
      if (message?.source?.provider !== 'sse-agent' || message.source.model !== input.agent) throw new Error('模型不匹配');
      stage = 'text';
      const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('');
      if (!text.includes(item.expect) || (item.forbid !== undefined && text.includes(item.forbid))) throw new Error('文本不匹配');
      await appendFile(process.env.SSE_HOST_RESULT, JSON.stringify({ index, elapsedMs: Date.now() - started }) + '\n', { mode: 0o600 });
      index++;
    }
  } catch {
    await appendFile(process.env.SSE_HOST_RESULT, JSON.stringify({ index, failure: stage }) + '\n', { mode: 0o600 });
    throw blocked();
  }
}
