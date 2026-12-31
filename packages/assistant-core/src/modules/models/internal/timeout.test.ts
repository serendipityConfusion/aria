import { afterEach, expect, test, vi } from 'vitest'
import { timedModelFetch, validTimeout } from '@aria/contracts/model-timeout'
import type { Database } from '../../../platform/db.js'
import type { ModelInput } from '../contract/index.js'
import { Models } from './models.js'
import { configuredProvider } from './config.js'
import { ClientModels } from './client.js'
import { openAIProvider, anthropicProvider, responsesProvider } from './provider.js'

afterEach(() => {
  vi.useRealTimers()
})

const scope = { userId: 'owner', assistantId: 'main', conversationId: 'conversation' }
const input: ModelInput = {
  ref: { ...scope, profileId: 'openai' },
  maxOutputTokens: 128,
  tools: [{ id: 'files.read', version: '1', description: 'read', inputSchema: { type: 'object' } }],
  taskId: 'task',
  stepId: 'step',
  signal: new AbortController().signal,
  manifest: {
    purpose: 'decision',
    templateVersion: '1',
    throughMessageSeq: 1,
    messageSeqs: [1],
    factsHash: '',
    toolVersions: [],
    resultRefs: [{ callId: 'read', attempt: 1 }],
    runtime: {},
    contentHash: '',
  },
  messages: [
    { role: 'user', content: '总结' },
    { role: 'tool', toolId: 'files.read', providerCallId: 'read', params: {}, content: '已有结果' },
  ],
}
function database() {
  const query = vi.fn(async (_sql: string, _args: unknown[]) => ({}))
  return { db: { forbidTransaction: () => {}, sql: () => ({ query }) } as unknown as Database, query }
}
test('provider timeout defaults and overrides are bounded', async () => {
  const env = { ARIA_MODEL_MODE: 'openai', ARIA_OPENAI_API_KEY: 'test' }
  for (const value of [-1, 0, 0.5, 1801, NaN, '10', null]) expect(validTimeout(value)).toBe(false)
  expect(() => configuredProvider({ ...env, ARIA_MODEL_TIMEOUT_SECONDS: '0' })).toThrow('INVALID_MODEL_TIMEOUT')
  for (const [settings, seconds] of [
    [{}, 180],
    [{ ARIA_MODEL_TIMEOUT_SECONDS: '240' }, 240],
    [{ ARIA_MODEL_TIMEOUT_SECONDS: '90', ARIA_OPENAI_TIMEOUT_SECONDS: '600' }, 600],
  ] as const) {
    const provider = configuredProvider({ ...env, ...settings })
    expect(provider.timeoutSeconds).toBe(seconds)
    await provider.close?.()
  }
})

test.each([true, false])('only SSE extends its deadline on activity: %s', async (stream) => {
  vi.useFakeTimers()
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const fetchModel = timedModelFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            writer = c
          },
        }),
        { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } },
      ),
    2,
  )
  const reader = (await fetchModel('https://example.test')).body!.getReader()
  for (let i = 0; i < (stream ? 3 : 1); i++) {
    await vi.advanceTimersByTimeAsync(1500)
    writer.enqueue(new Uint8Array([65]))
    expect((await reader.read()).done).toBe(false)
  }
  const failure = expect(reader.read()).rejects.toMatchObject({ name: 'TimeoutError' })
  await vi.advanceTimersByTimeAsync(stream ? 2001 : 501)
  await failure
})

test.each([true, false])(
  'local timeout retries only the model with unchanged tool results: retry succeeds %s',
  async (success) => {
    vi.useFakeTimers()
    const broker = new ClientModels()
    const route = 'local:' + crypto.randomUUID()
    const provider = broker.provider(scope, route, { format: 'openai', contextWindow: 8192, maxOutputTokens: 1024 })
    const { db, query } = database()
    const sent: unknown[] = []
    broker.subscribe(scope, (n) => {
      if (n.cancelled) return
      const job = broker.claim(scope, n.requestId, route, 2)!
      sent.push(job.body)
      if (success && sent.length === 2)
        broker.deliver(scope, n.requestId, {
          ticket: job.ticket,
          seq: 0,
          status: 200,
          stream: false,
          done: true,
          data: JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  tool_calls: [
                    { id: 'end', type: 'function', function: { name: 'aria_finish', arguments: '{"text":"ok"}' } },
                  ],
                },
              },
            ],
          }),
        })
    })
    const result = new Models(db, provider).decide(input)
    const check = success
      ? expect(result).resolves.toMatchObject({ kind: 'finish' })
      : expect(result).rejects.toThrow('TIMEOUT')
    await vi.advanceTimersByTimeAsync(5000)
    await check
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    expect(JSON.stringify(sent[1])).toContain('已有结果')
    expect(query.mock.calls.filter(([sql]) => sql.includes('error_code=$3')).map(([, args]) => args[2])).toEqual(
      success ? ['TIMEOUT'] : ['TIMEOUT', 'TIMEOUT'],
    )
    broker.close()
  },
)

test.each([
  [504, 'TIMEOUT', 2],
  [408, 'TIMEOUT', 2],
  [503, 'UNAVAILABLE', 1],
  [599, 'MODEL_NETWORK', 1],
] as const)('HTTP %i maps to %s with %i attempts', async (status, code, count) => {
  const { db } = database()
  const send = vi.fn(async () => new Response('{}', { status }))
  const provider = openAIProvider('test', 'test', send)
  await expect(new Models(db, provider).decide({ ...input, messages: [] })).rejects.toThrow(code)
  expect(send).toHaveBeenCalledTimes(count)
})

test('cancellation and retry use separate signals', async () => {
  const { db } = database()
  const controller = new AbortController()
  const request = vi.fn(async () => {
    controller.abort()
    throw new DOMException('TIMEOUT', 'TimeoutError')
  })
  const provider = { profileId: 'openai', model: 'test', request }
  await expect(new Models(db, provider).decide({ ...input, signal: controller.signal })).rejects.toThrow('CANCELLED')
  expect(request).toHaveBeenCalledTimes(1)
})

test('local streaming resets the claim deadline, then fails on silence and clears the ticket', async () => {
  vi.useFakeTimers()
  const broker = new ClientModels()
  const route = 'local:' + crypto.randomUUID()
  const provider = broker.provider(scope, route, { format: 'openai', contextWindow: 8192, maxOutputTokens: 1024 })
  const notices: string[] = []
  broker.subscribe(scope, (n) => {
    if (!n.cancelled) notices.push(n.requestId)
  })
  const out = provider.request('decision', [], 128, input.signal, [], () => {})
  const check = expect(out).rejects.toThrow('TIMEOUT')
  await vi.advanceTimersByTimeAsync(0)
  const request = notices[0]!
  expect(() => broker.claim(scope, request, route, 1801)).toThrow('INVALID_MESSAGE')
  const { ticket } = broker.claim(scope, request, route, 2)!
  for (let seq = 0; seq < 3; seq++) {
    await vi.advanceTimersByTimeAsync(1500)
    broker.deliver(scope, request, { seq, ticket, status: 200, stream: true, done: false, data: ': ping\n\n' })
  }
  await vi.advanceTimersByTimeAsync(2001)
  await check
  expect(broker.claim(scope, request, route)).toBeNull()
})

test('server request waiting for headers hits the configured deadline and retries once', async () => {
  vi.useFakeTimers()
  const { db } = database()
  const transport = vi.fn<typeof fetch>(
    (_, init) =>
      new Promise((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
      }),
  )
  const provider = openAIProvider('test', 'test', timedModelFetch(transport, 2))
  const check = expect(new Models(db, provider).decide(input)).rejects.toThrow('TIMEOUT')
  await vi.advanceTimersByTimeAsync(5000)
  await check
  expect(transport).toHaveBeenCalledTimes(2)
})

test('connection failures are distinct from HTTP 503 and do not retry', async () => {
  const { db } = database()
  const send = vi.fn(async () => {
    throw new TypeError('fetch failed')
  })
  const provider = openAIProvider('test', 'test', send)
  await expect(new Models(db, provider).decide(input)).rejects.toThrow('MODEL_NETWORK')
  expect(send).toHaveBeenCalledTimes(1)
})

test('failed attempts retain only their own validated token counts, independently of retries', async () => {
  const { db, query } = database()
  let n = 0
  const provider = openAIProvider('test', 'model', async () =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '' } }],
      usage:
        ++n === 1 ? { prompt_tokens: 52, completion_tokens: 11 } : { prompt_tokens: 2147483648, completion_tokens: -1 },
    }),
  )
  await expect(new Models(db, provider).decide(input)).rejects.toThrow('INVALID_RESPONSE')
  const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE model_requests'))
  expect(updates.map(([, values]) => values.slice(4))).toEqual([
    [52, 11, 'reported', null],
    [null, null, 'unknown', 'invalid_response'],
  ])
  expect(updates[0]![1][0]).not.toBe(updates[1]![1][0])
})

for (const stream of [true, false]) {
  test('Responses incomplete preserves usage before retry, stream=' + stream, async () => {
    const { db, query } = database()
    const response = { status: 'incomplete', output: [], usage: { input_tokens: 42, output_tokens: 7 } }
    const p = responsesProvider('test', 'test', async () =>
      stream ? sse({ type: 'response.incomplete', response }) : Response.json(response),
    )
    await expect(
      new Models(db, p).decide({ ...input, ref: { ...input.ref, profileId: p.profileId }, onPreview: () => {} }),
    ).rejects.toThrow('INVALID_RESPONSE')
    const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE model_requests'))
    expect(updates.map(([, args]) => args.slice(4))).toEqual([
      [42, 7, 'reported', null],
      [42, 7, 'reported', null],
    ])
  })
  test('Anthropic invalid reply retains only reported input, stream=' + stream, async () => {
    const { db, query } = database()
    const response = { content: [], usage: { input_tokens: 22 } }
    const p = anthropicProvider('test', 'test', async () =>
      stream ? sse({ type: 'message_start', message: response }) : Response.json(response),
    )
    await expect(
      new Models(db, p).decide({ ...input, ref: { ...input.ref, profileId: p.profileId }, onPreview: () => {} }),
    ).rejects.toThrow('INVALID_RESPONSE')
    const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE model_requests'))
    expect(updates.map(([, args]) => args.slice(4))).toEqual([
      [22, null, 'partial', 'invalid_response'],
      [22, null, 'partial', 'invalid_response'],
    ])
  })
}
function sse(event: object) {
  return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
}
test.each(['cancelled', 'timeout'] as const)(
  'partial usage survives %s without manufacturing output',
  async (reason) => {
    const { db, query } = database()
    const controller = new AbortController()
    const p: import('./provider.js').Provider = {
      profileId: 'openai',
      model: 'fixture',
      request: async (_p, _m, _max, _s, _tools, _preview, _effort, _answer, record) => {
        record?.({ prompt_tokens: 0 })
        if (reason === 'cancelled') controller.abort()
        throw Error('TIMEOUT')
      },
    }
    await expect(new Models(db, p).decide({ ...input, signal: controller.signal })).rejects.toThrow(
      reason.toUpperCase(),
    )
    const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE model_requests'))
    expect(updates).toHaveLength(reason === 'cancelled' ? 1 : 2)
    for (const [, args] of updates) expect(args.slice(4)).toEqual([0, null, 'partial', reason])
  },
)
