import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

export const name = 'sse-fixture';
export const inject = ['agents', 'sessionController', 'llm', 'tools'];

export function apply(ctx) {
  let executions = 0;
  ctx.tools.register({
    name: 'sse_fixture_echo',
    description: 'Echo the supplied fixture value.',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.value }] },
    execute(args) { executions++; return { value: args.value }; },
  });
  ctx.effect(() => {
    void run(ctx).then(() => {
      assert.equal(executions, 2);
      console.log('SSE_HOST_PASS');
      process.exit(0);
    }).catch(error => {
      console.error('SSE_HOST_FAIL', error.stack?.slice(0, 800));
      process.exit(1);
    });
  });
}

async function run(ctx) {
  await sleep(1200);
  assert.deepEqual((await ctx.llm.listModels('sse-agent')).map(item => item.id), ['fixture', 'alt']);
  const commands = ctx.sessionController.commands;
  const { sessionId } = await commands.create({ cwd: process.env.SSE_TEST_WORK, agentPreset: 'sse-agent' });
  const agent = ctx.agents.get(sessionId);
  for (const turn of [1, 2, 3, 4]) {
    if (turn === 4) await commands.selectModel({ sessionId, provider: 'sse-agent', model: 'alt' });
    const requestId = randomUUID();
    console.log('SSE_HOST_TURN', turn);
    await commands.prompt({ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: 'question ' + turn }] },
      { kind: 'user', rpcId: requestId });
    for (let i = 0; i < 160; i++) {
      if (agent.session.snapshotEvents().filter(e => e.type === 'turn/end').length >= turn) break;
      await sleep(100);
    }
    const events = agent.session.snapshotEvents();
    const end = events.findLast(e => e.type === 'turn/end');
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason));
    const assistant = events.filter(e => e.type === 'assistant/message');
    const last = assistant.at(-1).data;
    assert.equal(last.message.source.provider, 'sse-agent');
    assert.equal(last.message.source.model, turn === 4 ? 'alt' : 'fixture');
    assert.match(JSON.stringify(last.message.content), [/first answer/, /second answer/, /live answer/, /fourth answer/][turn - 1]);
    if (turn === 1) {
      assert.equal(last.usage.inputTokens, 7);
      assert.match(JSON.stringify(assistant), /host fixture reasoning/);
      const remote = events.filter(e => e.type === 'tool/result');
      assert.equal(remote.length, 2);
      assert.match(JSON.stringify(remote), /server result/);
    }
  }
}
