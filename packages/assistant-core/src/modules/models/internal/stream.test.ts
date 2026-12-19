import { expect, test } from 'vitest'
import { openAIProvider, anthropicProvider } from './provider.js'

const msgs = [{ role: 'user' as const, content: '你好' }]
const tools = [{ id: 'clock.now', description: '时间', version: '1', inputSchema: {} }]
const signal = new AbortController().signal
for (const [format, create] of [
  ['openai', openAIProvider],
  ['anthropic', anthropicProvider],
] as const) {
  function fixture(name: string, parts: string[], end = true) {
    const events =
      format === 'openai'
        ? [
            ...parts.map((args, i) => ({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        ...(!i ? { type: 'function', id: 'abc' } : {}),
                        function: { ...(!i ? { name } : {}), arguments: args },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })),
            ...(end
              ? [
                  { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
                  { choices: [], usage: { prompt_tokens: 8, completion_tokens: 4 } },
                ]
              : []),
          ]
        : [
            { type: 'message_start', message: { usage: { input_tokens: 8 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name, id: 'abc', input: {} } },
            ...parts.map((partial_json) => ({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json },
            })),
            ...(end
              ? [
                  { type: 'content_block_stop', index: 0 },
                  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
                  { type: 'message_stop' },
                ]
              : []),
          ]
    const body =
      events
        .map((e) => ('type' in e ? 'event: ' + e.type + '\n' : '') + 'data: ' + JSON.stringify(e) + '\n\n')
        .join('') + (format === 'openai' && end ? 'data: [DONE]\n\n' : '')
    return create('test', 'fake', async (_url, init) => {
      expect(JSON.parse(String(init?.body)).stream).toBe(true)
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
  }
  test(format + ' 只预览用户可见的 text，跨分片处理转义和 Unicode，保留 token 计数', async () => {
    const provider = fixture('aria_finish', ['{"te', 'xt":"早上', '好\\n\\uD83D', '\\uDE00\\"', '!"}'])
    const seen: string[] = []
    const r = await provider.request('decision', msgs, 500, signal, tools, (s) => seen.push(s))
    expect(seen).toContain('早上')
    expect(seen.at(-1)).toBe('早上好\n😀"!')
    expect(seen.every((s) => s.isWellFormed() && !s.includes('text'))).toBe(true)
    expect(r).toMatchObject({ kind: 'finish', text: '早上好\n😀"!', usage: { prompt_tokens: 8, completion_tokens: 4 } })
  })
  test(format + ' 工具参数不出现在预览，截断时不提交决定', async () => {
    const seen: string[] = []
    const call = await fixture('tool_1', ['{"text":"private"}']).request('decision', msgs, 500, signal, tools, (s) =>
      seen.push(s),
    )
    expect(call).toMatchObject({ kind: 'call', toolId: 'clock.now', params: { text: 'private' } })
    expect(seen).toEqual([])
    await expect(
      fixture('aria_ask', ['{"text":"incomplete"}'], false).request('decision', msgs, 500, signal, tools, () => {}),
    ).rejects.toThrow('INVALID_RESPONSE')
  })
}
test('本地普通问答也能分片预览，最后一段随正式答案提交', async () => {
  const { demoProvider } = await import('./provider.js')
  const seen: string[] = []
  const result = await demoProvider.request(
    'decision',
    [{ role: 'user', content: '为什么天空是蓝色的' }],
    500,
    signal,
    [],
    (s) => seen.push(s),
  )
  expect(seen.length).toBeGreaterThan(1)
  expect(result.kind === 'finish' && seen.every((s) => result.text.startsWith(s) && s !== result.text)).toBe(true)
})
test('网关未提供用量时保留未知状态，忽略流模式的 JSON 网关仍可返回完整结果', async () => {
  const fn = { name: 'aria_ask', arguments: JSON.stringify({ text: '选哪个城市？' }) }
  const events = [
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, type: 'function', id: 'ask', function: fn }] },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]
  const sse = events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'
  const fromSse = openAIProvider(
    'test',
    'fake',
    async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
  )
  const fromJson = openAIProvider('test', 'fake', async () =>
    Response.json({
      choices: [
        { message: { tool_calls: [{ type: 'function', id: 'ask', function: fn }] }, finish_reason: 'tool_calls' },
      ],
    }),
  )
  const expected = { kind: 'ask', text: '选哪个城市？' }
  expect(await fromJson.request('decision', msgs, 500, signal, tools, () => {})).toEqual(expected)
  expect(await fromSse.request('decision', msgs, 500, signal, tools, () => {})).toEqual(expected)
})
