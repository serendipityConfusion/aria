import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import type { LocalModelNotice } from '@aria/contracts'
import { ClientModels, validBudget } from './client.js'

const scope = { userId: 'one', assistantId: 'main', conversationId: 'chat' }
const other = { ...scope, assistantId: 'life' }
const route = 'local:' + randomUUID()
function relay() {
  const broker = new ClientModels()
  const client = broker.provider(scope, route, { format: 'openai', contextWindow: 8192, maxOutputTokens: 2048 })
  const abort = new AbortController()
  const notices: LocalModelNotice[] = []
  const foreign: LocalModelNotice[] = []
  broker.subscribe(other, (n) => foreign.push(n))
  broker.subscribe(scope, (n) => notices.push(n))
  const output = client.request('compact', [{ role: 'user', content: '摘要' }], 1024, abort.signal)
  return { broker, abort, notices, foreign, output }
}

test('跨助手隔离，未领取时重连可恢复，单次领取，顺序检查和完成后拒绝重放', async () => {
  const { broker, notices, foreign, output } = relay()
  await vi.waitFor(() => expect(notices).toHaveLength(1))
  const { requestId } = notices[0]!
  expect(foreign).toEqual([])
  const resumed: LocalModelNotice[] = []
  broker.subscribe(scope, (n) => resumed.push(n))
  expect(resumed).toEqual(notices)
  expect(broker.claim(other, requestId, route)).toBeNull()
  expect(broker.claim(scope, requestId, 'other')).toBeNull()
  const { ticket, body } = broker.claim(scope, requestId, route)!
  expect(body).not.toHaveProperty('model')
  expect(body).toMatchObject({ messages: [{ role: 'user', content: '摘要' }] })
  expect(broker.claim(scope, requestId, route)).toBeNull()
  const chunk = { seq: 0, data: '{"choices":[', ticket, stream: false, status: 200, done: false }
  expect(() => broker.deliver(other, requestId, chunk)).toThrow('STALE_REVISION')
  expect(() => broker.deliver(scope, requestId, { ...chunk, seq: 1 })).toThrow('STALE_REVISION')
  expect(() => broker.deliver(scope, requestId, { ...chunk, ticket: 'other' })).toThrow('STALE_REVISION')
  broker.deliver(scope, requestId, chunk)
  expect(() => broker.deliver(scope, requestId, chunk)).toThrow('STALE_REVISION')
  broker.deliver(scope, requestId, {
    ...chunk,
    seq: 1,
    data: '{"finish_reason":"stop","message":{"content":"摘要完成"}}]}',
    done: true,
  })
  await expect(output).resolves.toMatchObject({ kind: 'compact', text: '摘要完成' })
  expect(() => broker.deliver(scope, requestId, chunk)).toThrow('STALE_REVISION')
  broker.close()
  expect(notices).toHaveLength(1)
})

test.each(['abort', 'close', 'invalid', 'timeout'])('%s 终止本机请求，撤销待处理回执', async (action) => {
  if (action === 'timeout') vi.useFakeTimers()
  try {
    const { broker, abort, notices, foreign, output } = relay()
    const rejected = expect(output).rejects.toThrow()
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    const { requestId } = notices[0]!
    const { ticket } = broker.claim(scope, requestId, route)!
    if (action === 'abort') abort.abort()
    if (action === 'close') broker.close()
    if (action === 'timeout') {
      await vi.advanceTimersByTimeAsync(179000)
      expect(notices).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1000)
    }
    if (action === 'invalid')
      expect(() =>
        broker.deliver(scope, requestId, {
          ticket,
          seq: 0,
          status: 200,
          stream: false,
          data: 'x'.repeat(16001),
          done: false,
        }),
      ).toThrow('INVALID_MESSAGE')
    await rejected
    expect(notices.at(-1)).toEqual({ ...notices[0], cancelled: true })
    expect(foreign).toEqual([])
    expect(broker.claim(scope, requestId, route)).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test('拒绝旧 Codex App Server 预算，避免重定向为直连请求', () => {
  const broker = new ClientModels()
  const budget = { format: 'codex', contextWindow: 8192, maxOutputTokens: 2048 } as const
  expect(validBudget(route, budget)).toBe(false)
  expect(() => broker.provider(scope, route, budget)).toThrow('PROFILE_CHANGED')
  broker.close()
})
test('Responses 本机直连接收流式回复', async () => {
  const broker = new ClientModels()
  const budget = { format: 'openai-responses', contextWindow: 8192, maxOutputTokens: 2048 } as const
  const provider = broker.provider(scope, route, budget)
  const notices: LocalModelNotice[] = []
  broker.subscribe(scope, (notice) => notices.push(notice))
  const preview = vi.fn()
  try {
    const output = provider.request(
      'decision',
      [{ role: 'user', content: '你好' }],
      512,
      new AbortController().signal,
      [],
      preview,
    )
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    const { requestId } = notices[0]!
    const { ticket, body } = broker.claim(scope, requestId, route)!
    expect(body).toMatchObject({
      input: [{ role: 'user', content: '你好' }],
      max_output_tokens: 512,
      store: false,
    })
    expect(body).not.toHaveProperty('model')
    const item = { type: 'function_call', id: 'aria_preview', call_id: 'call_a', name: 'aria_finish' }
    const events = [
      { type: 'response.output_item.added', item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: item.id, delta: '{"text":"你好' },
      {
        type: 'response.completed',
        response: { status: 'completed', output: [{ ...item, arguments: '{"text":"你好！"}' }] },
      },
    ]
    broker.deliver(scope, requestId, {
      ticket,
      seq: 0,
      status: 200,
      stream: true,
      done: true,
      data: events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    })
    await expect(output).resolves.toMatchObject({ kind: 'finish', text: '你好！' })
    expect(preview).toHaveBeenCalledWith('你好')
  } finally {
    broker.close()
  }
})

test.each(['MODEL_TOOL_HISTORY', 'MODEL_INPUT_LIMIT', 'MODEL_PARAMETER', 'private server error'])(
  '本机 400 仅转发已知原因 · %s',
  async (data) => {
    const { broker, notices, output } = relay()
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    const { requestId } = notices[0]!
    const { ticket } = broker.claim(scope, requestId, route)!
    const send = () =>
      broker.deliver(scope, requestId, { seq: 0, data, ticket, stream: false, status: 400, done: true })
    if (data.startsWith('MODEL_')) {
      send()
      await expect(output).rejects.toMatchObject({ status: 400, code: data })
    } else {
      expect(send).toThrow('INVALID_MESSAGE')
      await expect(output).rejects.toThrow()
    }
    broker.close()
  },
)
