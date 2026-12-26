// Copy this file to an adapter directory. The host supplies the SDK through register().
export const apiVersion = 1;

function jobsCodec(route, base) {
  const stream = base(route);
  let path;
  let revision;
  const subscribe = () => ({ method: 'GET', url: path + '/events' });

  return {
    ...stream,
    async decode(frame, api) {
      const events = await stream.decode(frame, api);
      for (const event of events) if (event.type === 'demo.sources') revision = event.revision;
      return events;
    },
    restore(value) { revision = value.revision; },
    checkpoint() { if (revision !== undefined) return { revision }; },
    async request(input, api) {
      const job = await api.json({ body: { messages: input.messages, requestId: input.runId, revision } });
      if (!/^[0-9a-z_-]+$/i.test(job?.id ?? '')) throw new Error('任务服务未返回有效 id');
      path = '/jobs/' + job.id;
      api.started();
      return subscribe();
    },
    // The service replays strictly after Last-Event-ID. Never repeat the POST on reconnect.
    resume: subscribe,
    reply(body) { return { url: path + '/answers', body }; },
    cancel() { return { method: 'DELETE', url: path }; },
  };
}

function citations(codec) {
  return {
    ...codec,
    extensions: {
      ...codec.extensions,
      'demo.sources'(event) {
        return [{ type: 'citation', title: '检索来源', data: event.sources }];
      },
    },
  };
}

// Also used by the legacy example entry point.
export function createCodec(route, base) {
  return citations(jobsCodec(route, base));
}

export function register(api) {
  api.protocol('demo.jobs', route => jobsCodec(route, api.builtins['agent-v1']));
  api.decorate('demo.citations', codec => citations(codec));
  api.agent({ id: 'demo-jobs', name: '示例 · 异步任务', protocol: 'demo.jobs',
    use: ['demo.citations'], url: 'http://127.0.0.1:7461/jobs' });
}
