import { mkdtemp, readFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createCodec } from '../lib/sdk.js';
import { loadTarget } from './target.mjs';
import { carriesImage, CheckError, createSuite, runCase, verify, verifyDirectHistory } from './session.mjs';

const options = workerData;
const controller = new AbortController();
parentPort.once('message', () => controller.abort(new CheckError('CANCELLED')));
const send = row => parentPort.postMessage(row);
const request = globalThis.fetch;
let id = 'catalog';
let metrics = {};
let blocked;
let recording;
let requests = 0;
let streams = 0;
let sentImage = false;
const workspaces = [];
async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sse-check-'));
  workspaces.push(dir);
  return dir;
}

// All adapter I/O should go through the SDK. This guard is not a sandbox for untrusted JavaScript.
globalThis.fetch = async (url, init) => {
  if (id === 'catalog' || options.mode === 'offline') {
    blocked = 'OFFLINE_NETWORK';
    throw new CheckError(blocked);
  }
  if (options.mode === 'replay') {
    if (++requests !== 1 || init?.headers?.get('accept') !== 'text/event-stream') {
      blocked = 'REPLAY_REQUEST';
      throw new CheckError(blocked);
    }
    return new Response(recording, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (id === 'image') sentImage ||= await carriesImage(init?.body);
  const response = await request(url, init);
  if (response.ok && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream') streams++;
  return response;
};

// Surface only stable diagnostics. An exception from the service or an addon may include credentials.
function diagnosis(error) {
  if (blocked) return blocked;
  if (error instanceof CheckError) return error.message;
  if (id === 'catalog') return 'CATALOG';
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) return 'HTTP_' + error.status;
  const message = error?.message;
  if (typeof message === 'string' && message.startsWith('未设置 SSE 凭据环境变量')) return 'CREDENTIAL';
  if (message === 'SSE 请求连接失败') return 'CONNECT';
  if (message === 'SSE 响应需要 text/event-stream') return 'CONTENT_TYPE';
  if (message === '远端 Agent 报告执行失败' || message === 'Agent 返回错误事件') return 'REMOTE_ERROR';
  if (message === 'Agent 请求了未向其开放的本机工具') return 'TOOL_NOT_ALLOWED';
  if (message === 'SSE 流提前断开，未收到终止事件' || message === '外挂事件流提前结束，未收到终止事件') return 'EOF';
  if (error?.name === 'TimeoutError') return 'TIMEOUT';
  return 'PROTOCOL';
}

try {
  const route = await loadTarget(options);
  verify(route, 'NOT_FOUND');
  const probe = await createCodec(route);
  verify(!blocked, blocked);
  if (options.verifyDirect) {
    id = 'direct';
    verify(route.delivery === 'direct', 'DIRECT_ROUTE');
    verify(typeof probe.readSession === 'function', 'DIRECT_READER');
    id = 'catalog';
  }
  if (options.mode === 'replay') {
    try { recording = await readFile(options.replay); }
    catch { throw new CheckError('REPLAY_FILE'); }
    // No secrets are needed to decode a captured response.
    delete route.tokenEnv;
    delete route.headerEnv;
  }
  send({ id, ok: true });
  const suite = createSuite(route, globalThis.fetch, controller.signal, { verifyDirect: options.verifyDirect, workspace });
  try {
    for (const item of options.cases) {
      id = item.id;
      metrics = {};
      streams = 0;
      send({ start: id });
      controller.signal.throwIfAborted();
      await runCase(suite, item, options, metrics);
      verify(!blocked, blocked);
      if (recording) verify(requests === 1, 'REPLAY_REQUEST');
      else verify(streams > 0, 'NO_SSE');
      if (id === 'image') verify(sentImage, 'IMAGE_NOT_SENT');
      send({ id, ok: true, ...metrics });
      if (options.verifyDirect && id === 'recall') {
        id = 'direct';
        metrics = {};
        send({ start: id });
        await verifyDirectHistory(route, suite.direct, controller.signal);
        send({ id, ok: true });
      }
    }
    id = 'cleanup';
    metrics = {};
  } finally {
    try { await suite.bridge.dispose(); }
    finally {
      let failed = false;
      for (const dir of workspaces) {
        try { await rmdir(dir); }
        catch { failed = true; }
      }
      if (failed) throw new CheckError('WORKSPACE_CLEANUP');
    }
  }
  verify(!suite.ctx.cancelFailed, 'CANCEL_CONTROL');
  send({ done: true });
} catch (error) {
  send({ id, ok: false, code: diagnosis(error), ...metrics });
} finally {
  parentPort.close();
}
