import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function startDemo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sse-check-'))
  const threads = new Map()
  const pending = new Map()
  const cancellable = new Map()
  let cancellations = 0
  const server = createServer(async (req, res) => {
    const respond = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (req.method !== 'POST') return respond(405, { error: 'POST required' })
      if (req.url === '/reply' || req.url === '/cancel') {
        const wait = pending.get(body.id)
        if (req.url === '/cancel') {
          const timer = cancellable.get(body.runId)
          if (timer) {
            clearTimeout(timer)
            cancellable.delete(body.runId)
            cancellations++
          }
          for (const entry of pending.values()) {
            if (entry.runId === body.runId) {
              entry.cancel()
            }
          }
          return respond(200, { cancelled: true })
        }
        if (!wait || wait.runId !== body.runId || wait.type !== body.type) return respond(404, { error: 'unknown reply' })
        wait.resolve(body)
        return respond(200, { accepted: true })
      }
      if (req.url !== '/run') return respond(404, { error: 'unknown route' })
      if (body.version !== 1 || !Array.isArray(body.messages)) return respond(400, { error: 'invalid input' })
      const latest = body.messages.findLast(m => m.role === 'user')
      const last = body.messages.at(-1)
      const prompt = latest?.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? ''
      const previous = threads.get(body.remoteSessionId)
      const continuation = last?.role === 'tool' && previous?.awaitingTool
      const action = continuation ? 'tool' : /\[SSE:([a-z]+)\]/.exec(prompt)?.[1]
      const token = continuation ? previous.awaitingTool : /DSH-[A-F0-9]+/.exec(prompt)?.[0]
      if (!action || (!token && action !== 'recall')) return respond(400, { error: 'missing action or token' })
      const thread = body.remoteSessionId ?? randomUUID()
      if (body.remoteSessionId && !threads.has(thread)) return respond(400, { error: 'unknown thread' })
      if (!threads.has(thread)) threads.set(thread, {})
      const state = threads.get(thread)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      let seq = 0
      const emit = value => {
        if (!res.destroyed) res.write('id: ' + (++seq) + '\ndata: ' + JSON.stringify(value) + '\n\n')
      }
      const finish = () => {
        emit({ type: 'usage', usage: { inputTokens: 4, outputTokens: 3 } })
        emit({ type: 'done' })
        res.end()
      }
      const say = text => emit({ type: 'text', text })
      const waitFor = (id, type) => new Promise(resolve => {
        const cleanup = value => {
          clearTimeout(timer)
          pending.delete(id)
          res.off('close', cancel)
          resolve(value)
        }
        const cancel = () => cleanup(null)
        const timer = setTimeout(cancel, 30000)
        pending.set(id, { runId: body.runId, type, resolve: cleanup, cancel })
        res.once('close', cancel)
      })
      emit({ type: 'session', id: thread })
      if (last?.role === 'tool' && action === 'tool') {
        delete state.awaitingTool
        const result = last.content.filter(b => b.type === 'text').map(b => b.text).join('')
        say(result)
        finish()
        return
      }
      switch (action) {
        case 'hello':
        case 'stream':
          for (const part of ['收到 ', token, '，你好 🌏']) {
            say(part)
            await delay(12)
          }
          break
        case 'remember':
          state.token = token
          say(token)
          break
        case 'recall':
          if (!state.token) { emit({ type: 'error' }); res.end(); return }
          say(state.token)
          break
        case 'isolate':
        case 'recover':
        case 'usage':
          say(token)
          break
        case 'cancel':
          // The stream may disconnect before the separate cancellation POST arrives.
          clearTimeout(cancellable.get(body.runId))
          cancellable.set(body.runId, setTimeout(() => cancellable.delete(body.runId), 30000))
          say('正在等待 ' + token)
          await waitFor(randomUUID(), 'cancel')
          res.end()
          return
        case 'remote': {
          const id = randomUUID()
          emit({ type: 'tool.start', id, name: '远端检查', input: { value: token } })
          emit({ type: 'tool.delta', id, text: token })
          emit({ type: 'tool.result', id, output: token })
          say('远端完成 ' + token)
          break
        }
        case 'tool':
        case 'forbidden':
          if (action === 'tool') state.awaitingTool = token
          emit({ type: 'tool.call', id: randomUUID(), name: action === 'tool' ? 'sse_check_echo' : 'sse_forbidden',
            arguments: JSON.stringify({ value: token }) })
          break
        case 'live': {
          const id = randomUUID()
          emit({ type: 'tool.request', id, name: 'sse_check_echo', arguments: JSON.stringify({ value: token }) })
          const reply = await waitFor(id, 'tool.result')
          if (!reply) { res.end(); return }
          say((reply.content ?? []).filter(b => b.type === 'text').map(b => b.text).join(''))
          break
        }
        case 'question':
        case 'permission': {
          const id = randomUUID()
          if (action === 'question') {
            emit({ type: 'question', id, questions: [{ id: 'choice', question: '选择检查令牌',
              options: [{ label: token }, { label: '其他' }] }] })
          } else emit({ type: 'permission', id, reason: '允许检查 ' + token + '？' })
          const reply = await waitFor(id, action + '.result')
          if (!reply) { res.end(); return }
          say(action === 'question' ? (reply.answers?.[0]?.selected?.[0] ?? 'denied') : reply.approved ? token : 'denied')
          break
        }
        case 'image':
          if (latest.content.some(b => b.type === 'image')) say(token)
          else { emit({ type: 'error' }); res.end(); return }
          break
        case 'error':
          emit({ type: 'error' })
          res.end()
          return
        case 'eof':
          say('部分正文 ' + token)
          res.end()
          return
        default:
          emit({ type: 'error' })
          res.end()
          return
      }
      finish()
    } catch {
      if (res.headersSent) res.destroy()
      else respond(400, { error: 'invalid request' })
    }
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const agent = 'demo-check'
    const url = 'http://127.0.0.1:' + server.address().port + '/run'
    await writeFile(join(dir, 'demo.agent.json'), JSON.stringify({ apiVersion: 1, agents: [{
      id: agent, name: agent, url, protocol: 'agent-v1', history: 'delta',
      replyUrl: '/reply', cancelUrl: '/cancel', allowTools: ['sse_check_echo'], images: true,
    }] }, null, 2))
    let closing
    return { dir, agent, get cancellations() { return cancellations }, close() {
      return closing ??= (async () => {
        for (const timer of cancellable.values()) clearTimeout(timer)
        cancellable.clear()
        for (const entry of pending.values()) entry.cancel()
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
        await rm(dir, { recursive: true, force: true })
      })()
    } }
  } catch (error) {
    server.close()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}
