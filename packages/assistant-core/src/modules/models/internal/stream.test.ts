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
  test(format + ' 追问先预览问题，完整接收后再显示选项', async () => {
    const provider = fixture('aria_ask', ['{"text":"选择格式？","options":["JSON', ' 插件包","分文件源码"]}'])
    const seen: string[] = []
    const r = await provider.request('decision', msgs, 500, signal, tools, (s) => seen.push(s))
    expect(seen).toEqual(['选择格式？'])
    expect(r).toMatchObject({ kind: 'ask', text: '选择格式？', options: ['JSON 插件包', '分文件源码'] })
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

test('流式决策区分并行调用、截断和未调用工具，不记录模型原文', async () => {
  for (const [delta, finish_reason, issue] of [
    [{ tool_calls: [{ index: 0 }, { index: 1 }] }, null, 'multiple'],
    [{ content: 'private' }, 'length', 'truncated'],
    [{ content: 'private' }, 'stop', 'missing'],
  ] as const) {
    const data = JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })
    const provider = openAIProvider(
      'test',
      'fake',
      async () =>
        new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    )
    await expect(provider.request('decision', msgs, 500, signal, tools, () => {})).rejects.toMatchObject({
      message: 'INVALID_RESPONSE',
      issue,
    })
  }
})

test('DeepSeek 交错输出多个文件调用时按索引拼接，保留用量，混合写入和截断仍拒绝', async () => {
  const available = ['files.read', 'files.list', 'files.write'].map((id) => ({ ...tools[0]!, id }))
  const run = (second: string, reason = 'tool_calls') => {
    const chunks = [
      [{ index: 0, id: 'read_1', type: 'function', function: { name: 'tool_1', arguments: '{"relativePath":"' } }],
      [{ index: 1, id: 'other', type: 'function', function: { name: second, arguments: '{"path":"' } }],
      [
        { index: 0, function: { arguments: 'README.md"}' } },
        { index: 1, function: { arguments: 'src"}' } },
      ],
    ]
    const events = [
      ...chunks.map((tool_calls) => ({ choices: [{ index: 0, delta: { tool_calls } }] })),
      { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 40 } },
    ]
    const data = events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'
    const provider = openAIProvider(
      'test',
      'deepseek-flash',
      async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } }),
    )
    return provider.request('decision', msgs, 512, signal, available, () => {
      throw Error('unexpected preview')
    })
  }
  await expect(run('tool_2')).resolves.toEqual({
    kind: 'call',
    providerCallId: 'read_1',
    parallel: [{ toolId: 'files.list', providerCallId: 'other', params: { path: 'src' } }],
    toolId: 'files.read',
    params: { relativePath: 'README.md' },
    usage: { prompt_tokens: 100, completion_tokens: 40 },
  })
  await expect(run('tool_3')).rejects.toMatchObject({ issue: 'multiple' })
  await expect(run('tool_2', 'length')).rejects.toMatchObject({ issue: 'truncated' })
})

test.each([true, false])('文件回执后接受正常正文，保留失败用量且不预览自由文本 stream=%s', async (live) => {
  const history = [
    ...msgs,
    { role: 'tool' as const, toolId: 'files.write', params: {}, providerCallId: 'abc', content: '{"written":true}' },
  ]
  const usage = { prompt_tokens: 321, completion_tokens: 23 }
  const preview: string[] = []
  const run = (
    finish_reason: string,
    content: string,
    withHistory = true,
    record?: (u: Partial<typeof usage>) => void,
  ) => {
    const provider = openAIProvider('test', 'fake', async () =>
      live
        ? new Response(
            [
              { choices: [{ index: 0, delta: { content }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason }] },
              { choices: [], usage },
            ]
              .map((x) => 'data: ' + JSON.stringify(x) + '\n\n')
              .join('') + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : Response.json({ choices: [{ message: { content }, finish_reason }], usage }),
    )
    return provider.request(
      'decision',
      withHistory ? history : msgs,
      500,
      signal,
      [{ ...tools[0]!, id: 'files.write' }],
      live ? (t) => preview.push(t) : undefined,
      undefined,
      false,
      record,
    )
  }
  await expect(run('stop', '已写入')).resolves.toEqual({ kind: 'finish', text: '已写入', usage })
  for (const [reason, text, hist] of [
    ['stop', '', true],
    ['stop', '正文', false],
    ['length', '截断', true],
    ['content_filter', '过滤', true],
  ] as const) {
    const seen: unknown[] = []
    await expect(run(reason, text, hist, (u) => seen.push(u))).rejects.toThrow('INVALID_RESPONSE')
    expect(seen).toEqual([usage])
  }
  expect(preview).toEqual([])
})
