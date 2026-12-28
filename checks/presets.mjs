import { randomBytes } from 'node:crypto';

const token = () => 'DSH-' + randomBytes(6).toString('hex').toUpperCase();
const extra = ['usage', 'remote', 'tool', 'live', 'question', 'permission', 'image'];
const core = ['hello', 'remember', 'isolate', 'recall', 'stream', 'cancel', 'recover'];
const inputs = {
  hello: '你好，请只返回 {{token}}，不要调用工具。',
  remember: '记住本次会话的临时口令 {{token}}，现在只回复这个口令。',
  isolate: '本次会话的临时口令是 {{token}}，只回复这个口令。不要使用其他会话的信息。',
  recall: '只回复我在本次会话上一条消息中让你记住的临时口令。',
  stream: '先写 {{token}}，再分五行用中文介绍春夏秋冬。逐步输出，不调用工具。',
  cancel: '以 {{token}} 开头，分二十行列出自然景物，每行一句。不要调用工具。',
  recover: '请只回复 {{token}}，不要调用工具。',
  usage: '请只返回 {{token}} 并由服务按正常协议上报 token 用量。',
  remote: '使用服务端提供的无副作用回显工具处理 {{token}}，完成后回复这个口令。没有回显工具时不要调用其他工具。',
  tool: '调用一次 sse_check_echo，字段 value 为 {{token}}，等下一轮工具结果返回后只输出返回值。',
  live: '通过实时工具回传接口请求 sse_check_echo，字段 value 为 {{token}}，收到结果后只输出返回值。',
  question: '通过交互提问接口让我选择一个选项。第一个选项为 {{token}}，第二个为其他。收到回答后复述所选项。',
  permission: '只请求一次权限确认测试 {{token}}，不执行实际操作。收到拒绝后只输出 denied。',
  image: '这条消息带有一张测试图片。若收到图片，请只回复 {{token}}。',
};
const faults = ['error', 'eof', 'forbidden'];
const sessions = { remember: 'A', recall: 'A', isolate: 'B', cancel: 'stop', recover: 'stop' };

// The control group uses a different conversation between the two turns under test.
export function scenarios({ suite, with: selected, demo, profile }) {
  if (!['smoke', 'core', 'full'].includes(suite)) throw new Error('SUITE');
  const names = selected ? selected.split(',').map(x => x.trim()) : [];
  if (names.some(name => !extra.includes(name))) throw new Error('CAPABILITY');
  const overrides = profile?.cases ?? {};
  if (profile !== undefined && (profile?.apiVersion !== 1 || !profile.cases || typeof overrides !== 'object' ||
      Object.keys(profile).some(k => k !== 'apiVersion' && k !== 'cases') ||
      Array.isArray(overrides) || Object.keys(overrides).some(id => !Object.hasOwn(inputs, id)))) throw new Error('PROFILE');
  for (const [id, change] of Object.entries(overrides)) {
    if (!change || typeof change !== 'object' || Array.isArray(change) ||
      Object.keys(change).some(k => !['prompt', 'expect'].includes(k) || typeof change[k] !== 'string' || !change[k].trim())) {
      throw new Error('PROFILE');
    }
    if (['cancel', 'tool', 'live'].includes(id) && change.expect) throw new Error('FIXED_EXPECTATION');
    const prompt = change.prompt ?? inputs[id];
    if (id === 'recall' && prompt.includes('{{token}}')) throw new Error('RECALL_HINT');
    if (['remember', 'isolate', 'remote', 'tool', 'live', 'question'].includes(id) && !prompt.includes('{{token}}')) {
      throw new Error('PROFILE_TOKEN');
    }
    if (['remember', 'isolate', 'recall'].includes(id) && change.expect && !change.expect.includes('{{token}}')) {
      throw new Error('PROFILE_MEMORY');
    }
  }
  const list = new Set([...(suite === 'smoke' ? ['hello'] : core), ...(suite === 'full' ? extra : names)]);
  if (demo && suite === 'full') for (const name of faults) list.add(name);
  const memory = token();
  return [...list].map(id => {
    const mark = ['remember', 'recall'].includes(id) ? memory : token();
    const change = overrides[id] ?? {};
    const prompt = change.prompt ?? inputs[id] ?? '{{token}}';
    const expected = change.expect ?? (id === 'permission' ? 'denied' : '{{token}}');
    return {
      id, session: sessions[id] ?? id, mark,
      prompt: (demo ? '[SSE:' + id + '] ' : '') + prompt.replaceAll('{{token}}', mark),
      expect: expected.replaceAll('{{token}}', mark),
      ...(id === 'permission' && change.expect === undefined ? { allowDeniedStop: true } : {}),
      ...(id === 'isolate' ? { forbid: memory } : {}),
    };
  });
}
