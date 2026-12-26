import { agentV1, mapped } from './mapping.js';
import { openaiChat, openaiResponses } from './openai.js';
import { agUI, a2a } from './agents.js';
import { anthropic } from './anthropic.js';
import { extension, object } from './config.js';

export { parseSSE } from './sse.js';
export { agentV1, mapped, project } from './mapping.js';
export { openaiChat, openaiResponses, agUI, a2a, anthropic };

export const protocols = Object.freeze({
  'agent-v1': agentV1, mapped, 'ag-ui': agUI, 'a2a': a2a,
  'openai-chat': openaiChat, 'openai-responses': openaiResponses, anthropic,
});

export async function createCodec(route) {
  const plugin = await extension(route);
  const builtIn = Object.hasOwn(protocols, route.protocol) ? protocols[route.protocol] : undefined;
  const factory = route.module ? plugin.createCodec : builtIn;
  if (typeof factory !== 'function') throw new Error('没有可用的 SSE 协议适配器：' + route.protocol);
  const codec = await factory(route, builtIn);
  if (!object(codec) || typeof codec.request !== 'function' || typeof codec.decode !== 'function') {
    throw new Error('协议模块应返回 request 和 decode 方法');
  }
  return codec;
}
