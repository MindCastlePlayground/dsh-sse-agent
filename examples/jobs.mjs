// A hypothetical asynchronous task service. The POST creates a job. GET only observes that job.
export function createCodec(route, base) {
  const stream = base(route);
  let path;
  let revision;
  const subscribe = () => ({ method: 'GET', url: path + '/events' });
  return {
    ...stream,
    restore(value) { revision = value.revision; },
    checkpoint() { if (revision !== undefined) return { revision }; },
    async request(input, api) {
      const job = await api.json({ body: { messages: input.messages, requestId: input.runId, revision } });
      if (!/^[0-9a-z_-]+$/i.test(job?.id ?? '')) throw new Error('任务服务未返回有效 id');
      path = '/jobs/' + job.id;
      api.started();
      return subscribe();
    },
    // The example service guarantees unique ids and replays strictly AFTER Last-Event-ID.
    resume: subscribe,
    reply(body) { return { url: path + '/answers', body }; },
    cancel() { return { method: 'DELETE', url: path }; },
    extensions: {
      'demo.sources'(event) {
        revision = event.revision;
        return [{ type: 'citation', title: '检索来源', data: event.sources }];
      },
    },
  };
}
