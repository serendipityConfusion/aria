import { expect, test } from 'vitest'
import { configuredProvider } from './config.js'
import { responsesProvider } from './provider.js'

const signal = new AbortController().signal
const done = (output: unknown[], status = 'completed') => ({
  status,
  output,
  usage: { input_tokens: 6, output_tokens: 5 },
})
const call = (name: string, args: object) => ({
  type: 'function_call',
  call_id: 'call_a',
  name,
  arguments: JSON.stringify(args),
})
const eventStream = (events: object[]) =>
  new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })

test('支持独立的 Responses 启动入口', async () => {
  const provider = configuredProvider({
    ARIA_MODEL_MODE: 'openai-responses',
    ARIA_OPENAI_RESPONSES_API_KEY: 'test-key',
  })
  expect(provider).toMatchObject({ profileId: 'openai-responses', destination: 'api.openai.com' })
  await provider.close?.()
})

test('Responses 使用版本化根地址和 Bearer，流式决策仅以完成回执为准', async () => {
  const preview: string[] = []
  const p = responsesProvider(
    'test-key',
    'test-model',
    async (url, init) => {
      expect(String(url)).toBe('https://example.test/coding/v1/responses')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key')
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: 'test-model',
        instructions: '规则',
        stream: true,
        store: false,
        tool_choice: 'required',
        parallel_tool_calls: false,
        input: [{ role: 'user', content: '你好' }],
        tools: [
          { name: 'aria_ask', type: 'function' },
          { name: 'aria_finish', type: 'function' },
        ],
      })
      const item = { ...call('aria_finish', { text: '你好' }), id: 'fc_a' }
      return eventStream([
        { type: 'response.output_item.added', item },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_a', delta: item.arguments },
        { type: 'response.completed', response: done([item]) },
      ])
    },
    'https://example.test/coding/v1',
  )
  await expect(
    p.request(
      'decision',
      [
        { role: 'system', content: '规则' },
        { role: 'user', content: '你好' },
      ],
      512,
      signal,
      [],
      (s) => preview.push(s),
    ),
  ).resolves.toMatchObject({
    kind: 'finish',
    text: '你好',
    usage: { prompt_tokens: 6, completion_tokens: 5 },
  })
  expect(preview).toEqual(['你好'])
})

test('Responses 拒绝多动作、失败回执和中断的流', async () => {
  const item = call('aria_finish', { text: '好' })
  for (const events of [
    [{ type: 'response.completed', response: done([item, item]) }],
    [{ type: 'response.incomplete', response: done([item], 'incomplete') }],
    [{ type: 'response.output_item.done', item }],
  ]) {
    const p = responsesProvider('test-key', 'test', async () => eventStream(events))
    await expect(p.request('decision', [], 512, signal)).rejects.toThrow()
  }
})

test('Responses 使用 call_id 配对工具结果并解析非流式压缩回执', async () => {
  const tool = {
    id: 'clock.now',
    version: '1.0.0',
    description: '城市时间',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
  }
  const provider = responsesProvider('test-key', 'test-model', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.tools) {
      expect(body.input).toMatchObject([
        { role: 'user', content: '几点了' },
        { type: 'function_call', call_id: 'call_a', name: 'tool_1', arguments: '{"city":"上海"}' },
        { type: 'function_call_output', call_id: 'call_a', output: '10:00' },
      ])
      return Response.json(done([call('aria_finish', { text: '现在十点' })]))
    }
    expect(body.text.format).toEqual({ type: 'json_object' })
    return Response.json(done([{ type: 'message', content: [{ type: 'output_text', text: '{"notes":[]}' }] }]))
  })
  await expect(
    provider.request(
      'decision',
      [
        { role: 'user', content: '几点了' },
        { role: 'tool', toolId: 'clock.now', params: { city: '上海' }, providerCallId: 'call_a', content: '10:00' },
      ],
      512,
      signal,
      [tool],
    ),
  ).resolves.toMatchObject({ kind: 'finish', text: '现在十点' })
  await expect(
    provider.request('compact', [{ role: 'user', content: '返回 JSON' }], 512, signal),
  ).resolves.toMatchObject({ kind: 'compact', text: '{"notes":[]}', outputTokens: 5 })
})
