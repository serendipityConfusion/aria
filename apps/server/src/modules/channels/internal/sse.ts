import type { FastifyReply } from 'fastify'
import type { AgentQueries } from '@aria/assistant-core/contracts/agent'
import type { Scope } from '@aria/assistant-core/platform/scope'

// 数据库是事件来源。先订阅唤醒，再读取历史；慢连接等待 drain，不在内存里无限排队。
export async function stream(
  reply: FastifyReply,
  queries: AgentQueries,
  local: import('@aria/assistant-core/contracts/models').LocalModels,
  scope: Scope,
  after: number,
  authorized: () => boolean,
) {
  const raw = reply.raw
  let cursor = after,
    dirty = true,
    busy = true,
    closed = false
  let unsubscribeLocal: (() => void) | undefined
  let unsubscribePreview: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let pending: import('@aria/contracts').AnswerPreview | null | undefined
  let heartbeat: NodeJS.Timeout | undefined
  function close() {
    if (closed) return
    closed = true
    unsubscribe()
    unsubscribePreview?.()
    unsubscribeLocal?.()
    clearTimeout(timer)
    clearInterval(heartbeat)
    if (!raw.destroyed) raw.end()
  }
  function wake() {
    dirty = true
    if (!busy && !closed) void pump().catch(close)
  }
  const unsubscribe = queries.subscribe(scope, wake)
  const first = await queries.events(scope, cursor).catch((error) => {
    unsubscribe()
    throw error
  })
  reply.hijack()
  raw.on('close', close)
  raw.on('error', close)
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  raw.write('retry: 1200\n\n')
  unsubscribeLocal = local.subscribe(scope, (notice) => {
    if (closed || !authorized()) return close()
    raw.write('event: model.local\ndata: ' + JSON.stringify(notice) + '\n\n')
  })
  // Named, unnumbered SSE frames never move Last-Event-ID. A slow client
  // only retains the latest preview and catches up on durable events first.
  function flush() {
    timer = undefined
    if (closed || busy || pending === undefined) return
    if (!authorized()) {
      close()
      return
    }
    const value = pending
    pending = undefined
    if (!raw.write('event: answer.preview\ndata: ' + JSON.stringify(value) + '\n\n')) {
      busy = true
      raw.once('drain', () => {
        busy = false
        wake()
      })
    }
  }
  unsubscribePreview = queries.subscribePreview(scope, (preview) => {
    pending = preview
    if (!timer) timer = setTimeout(flush, 40)
  })
  async function pump(initial?: typeof first) {
    busy = true
    while (!closed && dirty) {
      if (!authorized()) {
        close()
        return
      }
      dirty = false
      const page = initial ?? (await queries.events(scope, cursor))
      if (initial) {
        initial = undefined
        dirty = true
      }
      for (const event of page) {
        if (closed) return
        cursor = event.seq
        if (!raw.write('id: ' + cursor + '\ndata: ' + JSON.stringify(event) + '\n\n')) {
          raw.once('drain', () => {
            busy = false
            wake()
          })
          return
        }
      }
      if (page.length === 500) dirty = true
    }
    busy = false
    if (!timer) flush()
  }
  heartbeat = setInterval(() => {
    if (!authorized()) {
      close()
      return
    }
    if (!busy) raw.write(': keepalive\n\n')
    wake()
  }, 15_000)
  await pump(first).catch(close)
}
