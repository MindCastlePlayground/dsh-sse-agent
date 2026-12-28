import { json, object, required } from './config.js';
import { userText } from './input.js';

const lookup = (source, path) => path.split('.').reduce((item, key) =>
  item != null && Object.hasOwn(item, key) ? item[key] : undefined, source);

// Only exact value references are interpreted. No eval, string substitutions or prototype lookup.
export function project(template, source) {
  if (Array.isArray(template)) return template.map(t => project(t, source));
  if (!object(template)) return template;
  if (Object.keys(template).length === 1 && (Object.hasOwn(template, '$') || Object.hasOwn(template, '$?'))) {
    const path = required(template.$ ?? template['$?'], '映射路径');
    const value = lookup(source, path);
    if (value === undefined && Object.hasOwn(template, '$')) throw new Error('SSE 映射缺少字段 ' + path);
    return value;
  }
  return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, project(v, source)]));
}

export function agentV1() {
  return {
    request(input) { return { body: { version: 1, ...input } }; },
    decode(frame) {
      if (frame.event === 'error') throw new Error('Agent 返回错误事件');
      if (frame.data === '[DONE]') return [{ type: 'done' }];
      const data = json(frame.data, 'Agent 事件');
      if (!object(data)) throw new Error('Agent 事件应为对象');
      if (frame.event !== 'message' && data.type && data.type !== frame.event) throw new Error('SSE 事件名和 type 不一致');
      const type = required(data.type ?? (frame.event !== 'message' ? frame.event : undefined), '事件 type');
      return [{ ...data, type }];
    },
  };
}

export function mapped(route) {
  const { mapping } = route;
  if (!object(mapping?.events) || !object(mapping.request)) throw new Error('mapped 需要 mapping.request 和 mapping.events');
  return {
    request(input) {
      const latest = input.messages.findLast(message => message.role === 'user');
      return project(mapping.request, { ...input, latest, get prompt() {
        return route.delivery === 'direct' ? userText(input)
          : latest?.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      } });
    },
    decode(frame) {
      if (frame.event === 'error') throw new Error('Agent 返回错误事件');
      if (mapping.doneData !== undefined && frame.data === mapping.doneData) return [{ type: 'done' }];
      const data = mapping.raw === true ? frame.data : json(frame.data, '映射事件');
      const fields = { data, frame };
      const key = required(lookup(fields, mapping.eventKey ?? 'frame.event'), '映射事件名');
      if (!Object.hasOwn(mapping.events, key)) return [{ type: 'extension', name: key, data }];
      const result = project(mapping.events[key], fields);
      return Array.isArray(result) ? result : [result];
    },
  };
}
