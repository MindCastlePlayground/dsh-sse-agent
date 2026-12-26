import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export function demoServer() {
  const jobs = new Map();
  return createServer(async (req, res) => {
    const text = (code, value) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const open = () => res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const emit = (id, value) => res.write('id: ' + id + '\ndata: ' + JSON.stringify(value) + '\n\n');
    let data = '';
    req.setEncoding('utf8');
    for await (const chunk of req) data += chunk;
    let body;
    try { body = data ? JSON.parse(data) : {}; }
    catch { return text(400, { error: 'bad JSON' }); }
    if (req.method === 'POST' && req.url === '/chat') {
      open();
      emit(1, { kind: 'opened', thread: body.thread ?? randomUUID() });
      emit(2, { kind: 'token', payload: { value: '收到：' } });
      emit(3, { kind: 'token', payload: { value: body.query } });
      emit(4, { kind: 'closed' });
      return res.end();
    }
    if (req.method === 'POST' && req.url === '/jobs') {
      const id = randomUUID();
      jobs.set(id, { revision: (body.revision ?? 0) + 1 });
      return text(201, { id });
    }
    const match = /^\/jobs\/([a-z0-9-]+)(?:\/events)?$/.exec(req.url);
    const id = match?.[1];
    const job = jobs.get(id);
    if (!job) return text(404, { error: 'unknown job' });
    if (req.method === 'DELETE') {
      jobs.delete(id);
      return text(200, { cancelled: true });
    }
    if (req.method !== 'GET') return text(405, { error: 'unsupported' });
    open();
    if (!req.headers['last-event-id']) {
      emit(1, { type: 'text', text: '任务已创建。' });
      // End this subscription before the result to exercise cursor-based resumption.
    } else if (req.headers['last-event-id'] === '1') {
      emit(2, { type: 'demo.sources', revision: job.revision, sources: ['本地示例'] });
      emit(3, { type: 'text', text: '已续接，第 ' + job.revision + ' 轮。' });
      emit(4, { type: 'done' });
      jobs.delete(id);
    } else emit(1, { type: 'error' });
    res.end();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  demoServer().listen(7461, '127.0.0.1', () => console.log('示例服务已启动 http://127.0.0.1:7461'));
}
