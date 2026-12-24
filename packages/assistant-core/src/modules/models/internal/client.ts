import { defaultTimeoutSeconds, validTimeout } from '@aria/contracts/model-timeout'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { LocalModelNotice, LocalModelBudget, LocalModelChunk } from '@aria/contracts'
import { sameScope, type Scope } from '../../../platform/scope.js'
import { fingerprint } from '../../../platform/hash.js'
import type { LocalModels } from '../contract/index.js'
import { anthropicProvider, openAIProvider, responsesProvider, type Provider } from './provider.js'
import { modelModes } from './config.js'

type Pending = {
  scope: Scope
  notice: LocalModelNotice
  body: Record<string, unknown>
  ticket?: string
  stream?: boolean
  seq: number
  size: number
  write: (chunk: LocalModelChunk) => void
  arm: (seconds: number) => void
  cancel: () => void
}

export function validBudget(id: string | null, value: LocalModelBudget) {
  return (
    typeof id === 'string' &&
    /^local:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) &&
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === 3 &&
    ['format', 'contextWindow', 'maxOutputTokens'].every((key) => Object.hasOwn(value, key)) &&
    modelModes.some((format) => format === value.format) &&
    Number.isSafeInteger(value.contextWindow) &&
    value.contextWindow <= 2147483647 &&
    Number.isSafeInteger(value.maxOutputTokens) &&
    value.maxOutputTokens > 0 &&
    value.maxOutputTokens < value.contextWindow
  )
}

const channel = (scope: Scope) => JSON.stringify([scope.userId, scope.assistantId, scope.conversationId])

// Only the provider's generated request body crosses this boundary. The client
// supplies the endpoint and credential directly to its own network transport.
export class ClientModels implements LocalModels {
  private pending = new Map<string, Pending>()
  private events = new EventEmitter()
  provider(scope: Scope, id: string, budget: LocalModelBudget): Provider {
    if (budget.format === 'codex') throw Error('PROFILE_CHANGED')
    const transport: typeof fetch = async (_url, init) => {
      if (typeof init?.body !== 'string') throw Error('INVALID_RESPONSE')
      const body = JSON.parse(init.body)
      delete body.model
      return this.request(scope, id, body, init.signal)
    }
    const adapter =
      budget.format === 'openai'
        ? openAIProvider('unused', 'client', transport)
        : budget.format === 'openai-responses'
          ? responsesProvider('unused', 'client', transport)
          : anthropicProvider('unused', 'client', transport)
    return {
      ...adapter,
      profileId: budget.format,
      model: '本机模型',
      localBinding: id,
      destination: '本机直连',
      recipient: fingerprint([id, budget.format]),
      contextWindow: budget.contextWindow,
      maxOutputTokens: budget.maxOutputTokens,
    }
  }
  private request(scope: Scope, routeId: string, body: Record<string, unknown>, signal?: AbortSignal | null) {
    return new Promise<Response>((resolve, reject) => {
      const requestId = randomUUID()
      const notice = { routeId, requestId }
      let writer: ReadableStreamDefaultController<Uint8Array> | undefined
      const finish = () => {
        this.pending.delete(requestId)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      const fail = (error: Error) => {
        if (!this.pending.has(requestId)) return
        finish()
        this.events.emit(channel(scope), { ...notice, cancelled: true })
        writer?.error(error)
        reject(error)
      }
      const cancel = () => fail(Error('UNAVAILABLE'))
      let timer: ReturnType<typeof setTimeout>
      const arm = (seconds: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new DOMException('TIMEOUT', 'TimeoutError')), seconds * 1000)
      }
      arm(defaultTimeoutSeconds)
      this.pending.set(requestId, {
        scope,
        notice,
        body,
        seq: 0,
        size: 0,
        arm,
        cancel,
        write: (chunk) => {
          if (chunk.status !== 200 && writer) {
            fail(
              Error(
                chunk.status === 504 || chunk.status === 408
                  ? 'TIMEOUT'
                  : chunk.status === 599
                    ? 'MODEL_NETWORK'
                    : 'UNAVAILABLE',
              ),
            )
            return
          }
          if (chunk.stream && !chunk.done) timer.refresh()
          if (!writer) {
            if (chunk.status !== 200) {
              finish()
              resolve(
                new Response(chunk.data ? JSON.stringify({ error: { code: chunk.data } }) : '{}', {
                  status: chunk.status,
                  headers: { 'content-type': 'application/json' },
                }),
              )
              return
            }
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                writer = controller
              },
              cancel,
            })
            resolve(
              new Response(stream, {
                headers: { 'content-type': chunk.stream ? 'text/event-stream' : 'application/json' },
              }),
            )
          }
          if (chunk.data) writer!.enqueue(new TextEncoder().encode(chunk.data))
          if (chunk.done) {
            finish()
            writer!.close()
          }
        },
      })
      if (signal?.aborted) return cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      this.events.emit(channel(scope), notice)
    })
  }
  subscribe(scope: Scope, notify: (notice: LocalModelNotice) => void) {
    this.events.on(channel(scope), notify)
    for (const job of this.pending.values()) if (sameScope(scope, job.scope) && !job.ticket) notify(job.notice)
    return () => {
      this.events.off(channel(scope), notify)
    }
  }
  claim(scope: Scope, requestId: string, routeId: string, timeoutSeconds: unknown = defaultTimeoutSeconds) {
    if (!validTimeout(timeoutSeconds)) throw Error('INVALID_MESSAGE')
    const job = this.pending.get(requestId)
    if (!job || !sameScope(scope, job.scope) || job.notice.routeId !== routeId || job.ticket) return null
    job.arm(timeoutSeconds)
    job.ticket = randomUUID()
    return { ticket: job.ticket, body: job.body }
  }
  deliver(scope: Scope, requestId: string, chunk: LocalModelChunk) {
    const job = this.pending.get(requestId)
    if (!job || !sameScope(scope, job.scope) || !job.ticket || chunk?.ticket !== job.ticket || chunk.seq !== job.seq)
      throw Error('STALE_REVISION')
    if (
      Object.keys(chunk).length !== 6 ||
      typeof chunk.data !== 'string' ||
      chunk.data.length > 16000 ||
      typeof chunk.done !== 'boolean' ||
      typeof chunk.stream !== 'boolean' ||
      !Number.isInteger(chunk.status) ||
      (chunk.status !== 200 &&
        (chunk.status < 400 ||
          chunk.status > 599 ||
          !chunk.done ||
          (chunk.data.length > 0 &&
            !(
              chunk.status === 400 &&
              !chunk.stream &&
              ['MODEL_INPUT_LIMIT', 'MODEL_TOOL_HISTORY', 'MODEL_PARAMETER'].includes(chunk.data)
            )))) ||
      (chunk.status === 200 && job.seq > 0 && chunk.stream !== job.stream) ||
      job.size + Buffer.byteLength(chunk.data) > 4 * 1024 * 1024 ||
      job.seq >= 2048
    ) {
      job.cancel()
      throw Error('INVALID_MESSAGE')
    }
    job.size += Buffer.byteLength(chunk.data)
    job.stream = chunk.stream
    job.seq++
    job.write(chunk)
  }
  close() {
    for (const job of this.pending.values()) job.cancel()
  }
}
