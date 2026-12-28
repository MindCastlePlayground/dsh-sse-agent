// OpenCode 2.x service API. This file is the entire addon. Install it only
// for a locally trusted OpenCode service, using its own discovery file.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const apiVersion = 1;
const routeId = 'opencode-v2';
const protocol = 'opencode.session.v2';

async function service() {
  const file = process.env.OPENCODE_SERVICE_STATE || join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'opencode', 'service.json');
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new Error('请先在同一用户环境启动 opencode service start，核对 OPENCODE_SERVICE_STATE'); }
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+\/?$/.test(state?.url) ||
      typeof state.password !== 'string' || !state.password) throw new Error('需要本机 OpenCode 服务的登录状态');
  return { url: new URL(state.url).origin, file: resolve(file), password: state.password };
}

function modelRef(value) {
  if (!value) return;
  const index = value.indexOf('/');
  if (index < 1 || index === value.length - 1) throw new Error('DSH_OPENCODE_MODEL 需要 provider/model');
  return { providerID: value.slice(0, index), id: value.slice(index + 1) };
}

function sessionPath(id) {
  if (!/^ses_[\w-]+$/.test(id)) throw new Error('无效的 OpenCode 会话标识');
  return '/api/session/' + id;
}

function questions(form) {
  if (!form.fields?.length || form.fields.some(f => f.hidden || f.when?.length ||
      !['string', 'multiselect'].includes(f.type))) {
    throw new Error('当前表单需要在 OpenCode 中处理');
  }
  return form.fields.map(f => {
    const options = f.options?.map(({ label, description }) => ({ label, description }));
    if (options && new Set(options.map(o => o.label)).size !== options.length) {
      throw new Error('不能区分同名的 OpenCode 选项');
    }
    return { id: f.key, question: f.title || form.title, detail: f.description,
      multiSelect: f.type === 'multiselect', ...(options?.length && { options }) };
  });
}

function formAnswer(form, answers) {
  return Object.fromEntries(form.fields.map(f => {
    const item = answers.find(a => a.id === f.key);
    if (!item) throw new Error('缺少 OpenCode 表单回答');
    const values = item.selected.map(label => {
      const option = f.options?.find(o => o.label === label);
      if (!option) throw new Error('无法匹配 OpenCode 表单选项');
      return option.value;
    });
    if (item.custom !== undefined && item.custom !== '') {
      if (f.options?.length && !f.custom) throw new Error('该 OpenCode 选项不接受自定义回答');
      values.push(item.custom);
    }
    if (f.type !== 'multiselect' && values.length !== 1) throw new Error('该 OpenCode 问题需一个回答');
    return [f.key, f.type === 'multiselect' ? values : values[0]];
  }));
}

const toolKinds = { read: 'read', edit: 'edit', write: 'edit', grep: 'search',
  glob: 'search', shell: 'execute', bash: 'execute', webfetch: 'fetch', websearch: 'search' };

function codec(api, route, password) {
  const headers = { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
  const get = url => ({ url, headers, method: 'GET' });
  const post = (url, body) => ({ url, headers, body });
  const forms = new Map();
  let pending;
  let active = false;
  return {
    async *stream(input, io) {
      const text = api.userText(input);
      let id = input.remoteSessionId;
      if (!id) {
        const body = { model: modelRef(route.model), agent: route.agent,
          location: input.workspace ? { directory: input.workspace } : undefined };
        const result = await io.json(post('/api/session', body));
        id = result.data?.id;
      } else {
        const { data } = await io.json(get(sessionPath(id)));
        if (data?.id !== id) throw new Error('OpenCode 原生会话不可用');
        if (input.workspace && resolve(data.location.directory) !== resolve(input.workspace)) {
          throw new Error('OpenCode 会话工作目录已经改变，请新建会话');
        }
      }
      const path = sessionPath(id);
      yield { type: 'session', id };
      const message = 'msg_' + input.runId;
      const subscribe = io.frames(get('/api/event'), async () => {
        // Queue behind any native client. Busy/idle timestamps can remain
        // out of order after an interruption, even for a reusable session.
        pending = message;
        io.started();
        await io.send(post(path + '/prompt', { id: message, text, delivery: 'queue' }));
      });
      const names = new Map();
      let finish, usage;
      for await (const frame of subscribe) {
        const { type, data } = JSON.parse(frame.data);
        if ((data?.sessionID ?? data?.form?.sessionID) !== id) continue;
        if (type === 'session.inbox.cancelled' && data.inboxID === message) {
          pending = undefined;
          yield { type: 'cancelled' };
          return;
        }
        if (type === 'session.inbox.delivered') {
          if (data.inboxID === message) {
            pending = undefined;
            active = true;
          } else if (active) {
            active = false;
            throw new Error('OpenCode 会话正在被其他客户端使用');
          }
        }
        if (!active) continue;
        if (type === 'session.execution.failed') { active = false; yield { type: 'error' }; return; }
        if (type === 'session.execution.interrupted') { active = false; yield { type: 'cancelled' }; return; }
        switch (type) {
          case 'session.text.delta':
            yield { type: 'text', text: data.delta };
            break;
          case 'session.tool.input.started':
            names.set(data.id, data.name);
            break;
          case 'session.tool.called': {
            const name = names.get(data.id) ?? 'tool';
            yield { type: 'tool.start', id: data.id, name: 'OpenCode · ' + name,
              kind: Object.hasOwn(toolKinds, name) ? toolKinds[name] : 'other' };
            break;
          }
          case 'session.tool.success':
          case 'session.tool.failed': {
            const isError = type === 'session.tool.failed';
            const output = data.content?.filter(p => p.type === 'text').map(p => p.text).join('\n');
            yield { type: 'tool.result', id: data.id, name: 'OpenCode · ' + (names.get(data.id) ?? 'tool'),
              output: output || (isError ? 'OpenCode 工具失败' : 'OpenCode 工具已完成'), isError };
            break;
          }
          case 'permission.asked':
            yield { type: 'permission', id: data.id,
              reason: ['OpenCode · ' + data.action, ...data.resources, data.message].filter(Boolean).join('\n') };
            break;
          case 'form.created':
            forms.set(data.form.id, data.form);
            yield { type: 'question', id: data.form.id, questions: questions(data.form) };
            break;
          case 'session.step.ended': {
            finish = data.finish;
            if (!data.tokens) break;
            usage ??= { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
            const { input, output, reasoning, cache } = data.tokens;
            usage.inputTokens += input;
            usage.outputTokens += output + reasoning;
            usage.reasoningTokens += reasoning;
            usage.cacheReadTokens += cache.read;
            usage.cacheWriteTokens += cache.write;
            break;
          }
          case 'session.execution.succeeded':
            active = false;
            if (usage) yield { type: 'usage', usage };
            yield { type: 'done', reason: finish === 'length' ? 'max-tokens' : 'stop', requestId: message };
            return;
        }
      }
    },
    cancel({ remoteSessionId }) {
      const path = sessionPath(remoteSessionId);
      if (pending) return { url: path + '/inbox/' + encodeURIComponent(pending), method: 'DELETE', headers };
      return active ? post(path + '/interrupt') : null;
    },
    reply({ type, remoteSessionId, id, approved, answers }) {
      const path = sessionPath(remoteSessionId);
      if (type === 'permission.result') {
        return post(path + '/permission/' + encodeURIComponent(id) + '/reply',
          { decision: approved === true ? 'once' : 'reject' });
      }
      const form = forms.get(id);
      if (type !== 'question.result' || !form) throw new Error('无法关联 OpenCode 表单');
      forms.delete(id);
      const url = path + '/form/' + encodeURIComponent(id);
      if (answers.every(item => !item.selected.length && !item.custom)) return { url, method: 'DELETE', headers };
      return post(url + '/reply', { answer: formAnswer(form, answers) });
    },
    async readSession(id, io) {
      const history = [];
      let page = '?order=asc';
      do {
        const result = await io.json(get(sessionPath(id) + '/message' + page));
        for (const m of result.data) {
          if (m.type === 'user') history.push({ role: 'user', text: m.text });
          if (m.type !== 'assistant') continue;
          const text = m.content.filter(p => p.type === 'text').map(p => p.text).join('');
          if (history.at(-1)?.role === 'assistant') history.at(-1).text += text;
          else if (text) history.push({ role: 'assistant', text });
        }
        page = result.cursor.next ? '?cursor=' + encodeURIComponent(result.cursor.next) : '';
      } while (page);
      return history;
    },
  };
}

export async function register(api) {
  const { url, file } = await service();
  const model = process.env.DSH_OPENCODE_MODEL || undefined;
  const agent = process.env.DSH_OPENCODE_AGENT || undefined;
  const workspace = process.env.DSH_OPENCODE_WORKSPACE || undefined;
  modelRef(model);
  api.protocol(protocol, async route => {
    const state = await service();
    if (route.id !== routeId || state.url !== url || state.file !== file || route.url !== url + '/') {
      throw new Error('OpenCode 服务或地址已变化，请重载外挂');
    }
    return codec(api, route, state.password);
  });
  api.agent({ id: routeId, name: model ? 'OpenCode · ' + model : 'OpenCode',
    url, model, agent, scope: JSON.stringify([file, agent]), workspace, delivery: 'direct', protocol });
}
