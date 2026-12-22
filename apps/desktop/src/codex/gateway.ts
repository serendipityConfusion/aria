import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { CodexGateway, ModelDraft, ReasoningEffort } from '@aria/contracts'
import { effortsFor } from '@aria/contracts/reasoning'

type Draft = {
  localId: string
  version: string
  binding?: string
  models?: { binding: string; model: string; reasoningEffort?: ReasoningEffort }[]
  profile: ModelDraft
}
type Destination = { view: CodexGateway; key: string; context: number; budget: number }
const limit = 32 * 1024 * 1024
const safe = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim() && s.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(s)

function destinations(draft: Draft, secret: Buffer): Destination[] {
  const p = draft?.profile
  if (!p || p.proxy || p.proxyAuth || !safe(p.name) || typeof p.baseUrl !== 'string') return []
  const { format, contextWindow: context, maxOutputTokens: budget } = p
  if (format !== 'openai' && format !== 'openai-responses' && format !== 'codex') return []
  const url = URL.parse(p.baseUrl)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href))
    return []
  if (
    !Number.isSafeInteger(context) ||
    context > 2147483647 ||
    !Number.isSafeInteger(budget) ||
    budget < 1 ||
    context <= budget
  )
    return []
  if (p.apiKey !== undefined && typeof p.apiKey !== 'string') return []
  const key = p.apiKey?.trim() ?? ''
  if (/[^\x21-\x7e]/.test(key)) return []
  const baseUrl = url.href.replace(/\/+$/, '')
  const choices = [
    { binding: draft.binding ?? draft.version, model: p.model, reasoningEffort: p.reasoningEffort },
    ...(Array.isArray(draft.models) ? draft.models.slice(0, 100) : []),
  ]
  return choices.flatMap((m) => {
    if (!m || !safe(m.model) || !safe(m.binding)) return []
    const model = m.model
    // The renderer can save a draft, but cannot turn an old binding into consent for a different endpoint.
    const id = createHmac('sha256', secret)
      .update(JSON.stringify([draft.localId, m.binding, baseUrl, format, model, context, budget, key]))
      .digest('hex')
    const effort =
      m.reasoningEffort && effortsFor('openai-responses').includes(m.reasoningEffort) ? m.reasoningEffort : ''
    return [{ view: { id, model, name: p.name, baseUrl, format, effort }, key, context, budget }]
  })
}

// Only allow fixed diagnostics through the relay. Fetch errors and response
// bodies can contain URLs, credentials, or provider-specific private data.
export class GatewayError extends Error {
  constructor(
    code: string,
    readonly detail: string,
  ) {
    super(code)
  }
}
const networkCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
])
function networkError(error: unknown) {
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined
  const code = error instanceof Error && error.name === 'TimeoutError' ? 'ETIMEDOUT' : cause?.code
  return new GatewayError('CODEX_GATEWAY_NETWORK', code && networkCodes.has(code) ? code : '')
}
async function responses(d: Destination, body: Record<string, unknown>, signal: AbortSignal) {
  const response = await fetch(d.view.baseUrl + '/responses', {
    method: 'POST',
    redirect: 'manual',
    signal,
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(d.key && { authorization: 'Bearer ' + d.key }),
    },
    body: JSON.stringify({ ...body, model: d.view.model, stream: true, store: false }),
  }).catch((error: unknown) => {
    throw networkError(error)
  })
  if (
    !response.ok ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream'
  ) {
    await response.body?.cancel().catch(() => {})
    const { status } = response
    const reject = (code: string) => new GatewayError('CODEX_GATEWAY_' + code, 'HTTP ' + status)
    if (status >= 300 && status < 400) throw reject('REDIRECT')
    if (status === 404 || status === 405) throw reject('PATH')
    if (status === 400 || status === 422) throw reject('REQUEST')
    if (status === 401 || status === 403) throw reject('AUTH')
    if (status === 429) throw reject('LIMIT')
    if (status >= 500) throw reject('SERVER')
    throw reject('PROTOCOL')
  }
  return response.body
}

// A diagnostic has no access to a session, CLI, tools or local files and never executes returned calls.
async function probe(d: Destination) {
  const abort = AbortSignal.timeout(45000)
  const stream = await responses(
    d,
    {
      input: [{ role: 'user', content: 'Call aria_probe exactly once with value "ok". Do not produce text.' }],
      tools: [
        {
          type: 'function',
          name: 'aria_probe',
          description: 'Check tool support only.',
          parameters: {
            type: 'object',
            properties: { value: { type: 'string', enum: ['ok'] } },
            required: ['value'],
            additionalProperties: false,
          },
        },
      ],
      tool_choice: 'auto',
      max_output_tokens: Math.min(d.budget, 2048),
    },
    abort,
  )
  try {
    const decoder = new TextDecoder()
    const calls = new Set<string>()
    const accept = (item: Record<string, unknown>) => {
      if (item.type !== 'function_call') return
      if (
        item.name !== 'aria_probe' ||
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        typeof item.arguments !== 'string'
      )
        throw Error()
      const args = JSON.parse(item.arguments)
      if (args.value !== 'ok' || Object.keys(args).length !== 1) throw Error()
      calls.add(item.call_id)
    }
    let pending = ''
    let size = 0
    for await (const chunk of stream) {
      if ((size += chunk.byteLength) > 1024 * 1024) throw Error()
      pending += decoder.decode(chunk, { stream: true })
      const frames = pending.split(/\r?\n\r?\n/)
      pending = frames.pop()!
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n')
        if (!data) continue
        const event = JSON.parse(data)
        if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) throw Error()
        if (event.type === 'response.output_item.done') accept(event.item)
        if (event.type === 'response.completed') {
          if (!event.response || (event.response.status && event.response.status !== 'completed')) throw Error()
          event.response.output?.forEach(accept)
          if (calls.size !== 1) throw Error()
          return { ok: true }
        }
      }
    }
  } catch {
    /* Never expose provider text or a malformed response to the renderer. */
  }
  throw Error('CODEX_GATEWAY_TOOLS')
}

export class Gateways {
  constructor(
    private drafts: () => Promise<Draft[]>,
    private secret: Buffer,
  ) {}
  private async all() {
    return (await this.drafts()).flatMap((d) => destinations(d, this.secret))
  }
  async list() {
    return (await this.all()).map((d) => d.view)
  }
  private async resolve(id: unknown) {
    const d = (await this.all()).find((d) => d.view.id === id)
    if (!d) throw Error('CODEX_GATEWAY_CHANGED')
    return d
  }
  async handoff(id: string) {
    const { view, context, budget } = await this.resolve(id)
    return { view, context, output: budget }
  }
  private async approved(id: unknown, origin: unknown) {
    const d = await this.resolve(id)
    if (origin !== new URL(d.view.baseUrl).origin) throw Error('CODEX_GATEWAY_DENIED')
    return d
  }
  async check(id: unknown, origin: unknown) {
    await this.approved(id, origin)
  }
  async probe(id: unknown, origin: unknown) {
    return probe(await this.approved(id, origin))
  }
  // One authenticated loopback endpoint per Codex subprocess. The saved key never enters
  // CLI arguments, the subprocess environment, project files or a thread's configuration.
  async open(view: CodexGateway) {
    const { context } = await this.resolve(view.id)
    const token = randomBytes(32).toString('hex')
    const provider = 'aria_' + view.id.slice(0, 24)
    let failure = ''
    let detail = ''
    let observe: ((effort: string) => void) | undefined
    const server = createServer(async (req, res) => {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/responses' ||
        req.headers.authorization !== 'Bearer ' + token ||
        req.headers.origin
      ) {
        res.writeHead(403).end()
        return
      }
      failure = detail = ''
      const cancel = new AbortController()
      res.once('close', () => cancel.abort())
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          if ((size += chunk.length) > limit) throw Error('CODEX_GATEWAY_SIZE')
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.model !== view.model || body.stream !== true || !Array.isArray(body.input))
          throw Error('CODEX_GATEWAY_PROTOCOL')
        const d = await this.resolve(view.id)
        delete body.client_metadata
        delete body.prompt_cache_key
        delete body.service_tier
        body.max_output_tokens = d.budget
        // Capture only the main request, before any tool or delegated turns.
        const report = observe
        observe = undefined
        const stream = await responses(d, body, AbortSignal.any([cancel.signal, AbortSignal.timeout(300000)]))
        const effort = body.reasoning?.effort
        report?.(typeof effort === 'string' && /^[a-z]{1,24}$/.test(effort) ? effort : '')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const upstream = Readable.fromWeb(stream)
        // pipeline destroys the outgoing response on upstream failure, which
        // also trips the downstream close handler. Record the cause first.
        upstream.once('error', (error) => {
          if (cancel.signal.aborted) return
          const problem = networkError(error)
          failure = problem.message
          detail = problem.detail
        })
        await pipeline(upstream, res)
      } catch (e) {
        if (!cancel.signal.aborted && !failure) {
          failure = e instanceof Error && e.message.startsWith('CODEX_GATEWAY_') ? e.message : 'CODEX_GATEWAY_PROTOCOL'
          detail = e instanceof GatewayError ? e.detail : ''
        }
        if (!res.headersSent) res.writeHead(400).end()
        else res.destroy()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      throw Error('CODEX_GATEWAY_NETWORK')
    }
    const config =
      'model_providers.' +
      provider +
      '={name="Aria",base_url="http://127.0.0.1:' +
      addr.port +
      '/v1",wire_api="responses",env_key="ARIA_GATEWAY_KEY",request_max_retries=0,stream_max_retries=0}'
    return {
      provider,
      token,
      context,
      config,
      failure: () => failure,
      detail: () => detail,
      observeNextEffort(fn: (effort: string) => void) {
        failure = detail = ''
        observe = fn
      },
      close() {
        server.close()
        server.closeAllConnections()
      },
    }
  }
}
export type GatewayRelay = Awaited<ReturnType<Gateways['open']>>
