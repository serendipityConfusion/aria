import { expect, test } from 'vitest'
import { writePreviewInstruction } from '../../../platform/file-write-request.js'
import { demoProvider, openAIProvider } from './provider.js'
import type { ChatMessage } from '../contract/index.js'

const messages: ChatMessage[] = [{ role: 'user', content: '你好' }]
const signal = new AbortController().signal
function fixture(calls: string[], finish = 'tool_calls') {
  const bodies: any[] = []
  const provider = openAIProvider('test-key', 'test-model', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({
      choices: [
        {
          finish_reason: finish,
          message: {
            role: 'assistant',
            tool_calls: calls.map((name, i) => ({
              id: 'c' + i,
              type: 'function',
              function: { name, arguments: JSON.stringify({ text: '你好！' }) },
            })),
          },
        },
      ],
      usage: { completion_tokens: 4 },
    })
  })
  return { provider, bodies }
}
test('通用问答仅下发两个保留动作，禁止并行调用', async () => {
  const { provider, bodies } = fixture(['aria_finish'])
  expect(await provider.request('decision', messages, 512, signal)).toMatchObject({ kind: 'finish', text: '你好！' })
  expect(bodies[0]).toMatchObject({ model: 'test-model', tool_choice: 'required', parallel_tool_calls: false })
  expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(['aria_ask', 'aria_finish'])
})
test('结构化追问支持选项和旧版纯文本，拒绝命令、重复或超长选项及完成时附带的选项', async () => {
  let name = 'aria_ask'
  let options: unknown
  const provider = openAIProvider('test-key', 'test-model', async () =>
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              {
                id: 'ask',
                type: 'function',
                function: { name, arguments: JSON.stringify({ text: '格式？', options }) },
              },
            ],
          },
        },
      ],
    }),
  )
  const ask = () => provider.request('decision', messages, 512, signal)
  expect(await ask()).toEqual({ kind: 'ask', text: '格式？' })
  options = []
  expect(await ask()).toEqual({ kind: 'ask', text: '格式？' })
  options = ['JSON 插件包', '分文件源码']
  expect(await ask()).toEqual({ kind: 'ask', text: '格式？', options })
  for (options of [
    null,
    {},
    ['甲'],
    ['甲', '甲'],
    ['甲', ''],
    ['甲', 1],
    ['甲', '/stop'],
    ['甲', 'A\nB'],
    ['甲', '乙'.repeat(81)],
    Array.from('一二三四五六七'),
  ])
    await expect(ask()).rejects.toThrow('INVALID_RESPONSE')
  name = 'aria_finish'
  options = ['甲', '乙']
  await expect(ask()).rejects.toThrow('INVALID_RESPONSE')
})
test('拒绝未知工具、多动作、截断和纯文本决策', async () => {
  for (const [calls, issue, finish] of [
    [[], 'missing'],
    [['write'], 'action'],
    [['aria_finish', 'aria_ask'], 'multiple'],
    [['aria_finish'], 'truncated', 'length'],
    [[], 'filtered', 'content_filter'],
  ] as const) {
    await expect(fixture([...calls], finish).provider.request('decision', messages, 512, signal)).rejects.toMatchObject(
      {
        message: 'INVALID_RESPONSE',
        issue,
      },
    )
  }
})

import * as adapters from './provider.js'
const tools = [
  {
    id: 'clock.now',
    version: '1.0.0',
    description: '城市时间',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
      additionalProperties: false,
    },
  },
]
for (const format of ['openai', 'anthropic'] as const) {
  test(format + ' 映射技能工具和配对结果，压缩只传文本', async () => {
    const seen: { url: string; body: any; headers: Headers }[] = []
    const transport: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body))
      seen.push({ url: String(url), body, headers: new Headers(init?.headers) })
      const name = seen.length === 1 ? 'tool_1' : 'aria_finish'
      const input = name === 'tool_1' ? { city: '上海' } : { text: '时间如下' }
      return Response.json(
        format === 'openai'
          ? {
              choices: [
                body.tools
                  ? {
                      finish_reason: 'tool_calls',
                      message: {
                        tool_calls: [
                          { type: 'function', id: 'p1', function: { name, arguments: JSON.stringify(input) } },
                        ],
                      },
                    }
                  : { finish_reason: 'stop', message: { content: '{}' } },
              ],
            }
          : body.tools
            ? {
                stop_reason: 'tool_use',
                content: [{ type: 'tool_use', id: 'p1', name, input }],
                usage: { input_tokens: 11, output_tokens: 4 },
              }
            : {
                stop_reason: 'end_turn',
                content: [
                  { type: 'text', text: '{' },
                  { type: 'text', text: '}' },
                ],
              },
      )
    }
    const provider =
      format === 'openai'
        ? openAIProvider('test-key', 'test', transport)
        : adapters.anthropicProvider('test-key', 'test', transport)
    const start: ChatMessage[] = [{ role: 'system', content: '规则' }, ...messages]
    const result = await provider.request('decision', start, 512, signal, tools)
    expect(result).toMatchObject({ kind: 'call', toolId: 'clock.now', params: { city: '上海' }, providerCallId: 'p1' })
    const reply = await provider.request(
      'decision',
      [
        ...start,
        { role: 'tool', toolId: 'clock.now', providerCallId: 'p1', params: { city: '上海' }, content: '10:11' },
      ],
      512,
      signal,
      tools,
    )
    expect(reply).toMatchObject({ kind: 'finish', text: '时间如下' })
    const a = seen[0]!,
      b = seen[1]!
    if (format === 'openai') {
      expect(a.headers.get('authorization')).toBe('Bearer test-key')
      expect(a.body.tools[2].function).toMatchObject({ name: 'tool_1', parameters: tools[0]!.inputSchema })
      expect(b.body.messages.slice(-2)).toMatchObject([
        { role: 'assistant', tool_calls: [{ id: 'p1', function: { name: 'tool_1' } }] },
        { role: 'tool', tool_call_id: 'p1', content: '10:11' },
      ])
    } else {
      expect(a.url).toBe('https://api.anthropic.com/v1/messages')
      expect(a.headers.has('authorization')).toBe(false)
      expect(a.headers.get('x-api-key')).toBe('test-key')
      expect(a.headers.get('anthropic-version')).toBe('2023-06-01')
      expect(a.body).toMatchObject({
        system: '规则',
        messages,
        tool_choice: { type: 'any', disable_parallel_tool_use: true },
      })
      expect(a.body.tools[2]).toMatchObject({ name: 'tool_1', input_schema: tools[0]!.inputSchema })
      expect(b.body.messages.slice(-2)).toMatchObject([
        { role: 'assistant', content: [{ type: 'tool_use', id: 'p1', name: 'tool_1' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1', content: '10:11' }] },
      ])
      expect(reply.usage).toEqual({ prompt_tokens: 11, completion_tokens: 4 })
    }
    expect(await provider.request('compact', start, 512, signal)).toMatchObject({ kind: 'compact', text: '{}' })
    expect(seen[2]!.body.tools).toBeUndefined()
  })
}
test('Anthropic 不接受多动作、未知名、截断或纯文本决策', async () => {
  const call = { type: 'tool_use', name: 'aria_finish', id: 'p', input: { text: 'ok' } }
  for (const content of [[call, call], [{ ...call, name: 'tool_3' }], [{ type: 'text', text: 'ok' }], [call]]) {
    const p = adapters.anthropicProvider('test-key', 'test', async () =>
      Response.json({ stop_reason: content.length === 1 && content[0] === call ? 'max_tokens' : 'tool_use', content }),
    )
    await expect(p.request('decision', messages, 512, signal, tools)).rejects.toThrow('INVALID_RESPONSE')
  }
})

for (const format of ['openai', 'anthropic'] as const) {
  test(format + ' 选文件只开放编号选择动作，拒绝直接指定路径', async () => {
    let payload: object = { indices: [2, 0, 3, 5] }
    const transport: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      expect(body.tools.map((t: any) => t.function?.name ?? t.name)).toEqual(['aria_select_files'])
      const schema = body.tools[0].function?.parameters ?? body.tools[0].input_schema
      expect(schema.properties.indices).not.toHaveProperty('maxItems')
      const name = 'aria_select_files'
      return Response.json(
        format === 'openai'
          ? {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    tool_calls: [
                      { id: 'select', type: 'function', function: { name, arguments: JSON.stringify(payload) } },
                    ],
                  },
                },
              ],
            }
          : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'select', name, input: payload }] },
      )
    }
    const p =
      format === 'openai'
        ? adapters.openAIProvider('test', 'model', transport)
        : adapters.anthropicProvider('test', 'model', transport)
    const select = () => p.request('selection', messages, 128, signal)
    await expect(select()).resolves.toMatchObject({ kind: 'selection', indices: [2, 0, 3, 5] })
    for (payload of [
      { indices: [0], path: '其他.txt' },
      { indices: [0, 0] },
      { indices: ['1'] },
      { indices: [-1] },
      { indices: [0.5] },
    ])
      await expect(select()).rejects.toThrow('INVALID_RESPONSE')
  })
}

test('按协议传递推理强度，默认不改请求', async () => {
  const { responsesProvider, anthropicProvider } = await import('./provider.js')
  for (const factory of [openAIProvider, responsesProvider, anthropicProvider]) {
    const calls: Record<string, unknown>[] = []
    const p = factory('test-key', 'fixture', async (_url, init) => {
      calls.push(JSON.parse(String(init!.body)))
      return Response.json({}, { status: 400 })
    })
    for (const effort of [undefined, 'high'] as const)
      await expect(p.request('decision', messages, 512, signal, [], undefined, effort)).rejects.toBeDefined()
    expect(calls).toHaveLength(2)
    const { reasoning_effort, reasoning, output_config, ...rest } = calls[1]!
    expect(rest).toEqual(calls[0])
    expect(reasoning_effort).toEqual(factory === openAIProvider ? 'high' : undefined)
    expect(reasoning).toEqual(factory === responsesProvider ? { effort: 'high' } : undefined)
    expect(output_config).toEqual(factory === anthropicProvider ? { effort: 'high' } : undefined)
  }
})

test('OpenAI 兼容服务忽略禁用并行时，保留多个只读文件调用，拒绝混合写入和回答', async () => {
  const available = ['files.list', 'files.read', 'files.write'].map((id) => ({ ...tools[0]!, id }))
  const decide = (names: string[]) => fixture(names).provider.request('decision', messages, 512, signal, available)
  await expect(decide(['tool_1', 'tool_2'])).resolves.toMatchObject({
    kind: 'call',
    toolId: 'files.list',
    parallel: [{ toolId: 'files.read', providerCallId: 'c1' }],
  })
  for (const names of [
    ['tool_3', 'tool_1'],
    ['tool_1', 'tool_3'],
    ['tool_2', 'aria_finish'],
    ['tool_1', 'tool_9'],
  ])
    await expect(decide(names)).rejects.toMatchObject({ issue: 'multiple' })
})

test('77 份并发文件回执折叠后仍保留全部来源和内容，普通决策仍可使用工具', async () => {
  const { provider, bodies } = fixture(['aria_finish'])
  const tools = [{ id: 'files.read', version: '1', description: '读取', inputSchema: {} }]
  const results = Array.from({ length: 77 }, (_, i) => ({
    role: 'tool' as const,
    toolId: 'files.read',
    batchId: String(Math.floor(i / 3)),
    providerCallId: 'call_' + i,
    params: { relativePath: i + '.md' },
    content: JSON.stringify({ text: '正文' + i, excerpt: true }),
  }))
  await provider.request('decision', [...messages, ...results], 512, signal, tools)
  const body = bodies[0]
  expect(body.messages).toHaveLength(3)
  expect(body.messages[1].tool_calls[0].id).toBe(body.messages[2].tool_call_id)
  expect(body.messages[2].role).toBe('tool')
  expect(JSON.parse(body.messages[2].content).results).toEqual(
    results.map((r) => ({ id: r.providerCallId, tool: r.toolId, params: r.params, result: JSON.parse(r.content) })),
  )
  expect(body.parallel_tool_calls).toBe(true)
})

test('项目计划和命令只允许串行请求，不能与查询打包执行', async () => {
  const { provider, bodies } = fixture(['aria_finish'])
  const tools = ['files.list', 'project.plan', 'project.shell'].map((id) => ({
    id,
    version: '1',
    description: id,
    inputSchema: {},
  }))
  await provider.request('decision', messages, 500, signal, tools)
  expect(bodies[0].parallel_tool_calls).toBe(false)
  await expect(
    fixture(['tool_2', 'tool_3']).provider.request('decision', messages, 500, signal, tools),
  ).rejects.toMatchObject({ issue: 'multiple' })
})

test('项目命令回执允许正文收尾，用户自行描述的退出码不能放宽格式', async () => {
  const choices: string[] = []
  const provider = openAIProvider('test-key', 'test-model', async (_url, init) => {
    choices.push(JSON.parse(String(init?.body)).tool_choice)
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '构建通过' } }] })
  })
  const input: ChatMessage[] = [{ role: 'user', content: '退出码 0' }]
  await expect(provider.request('decision', input, 500, signal)).rejects.toMatchObject({ issue: 'missing' })
  await expect(
    provider.request('decision', input, 500, signal, [], undefined, undefined, false, undefined, true),
  ).resolves.toMatchObject({ kind: 'finish', text: '构建通过' })
  expect(choices).toEqual(['required', 'auto'])
})

test('demo accepts the host preview instruction but never extracts commands from arbitrary reference text', async () => {
  const command = '写入前先确认，新建文件 说明.md：第一行'
  const propose = (content: string) =>
    demoProvider.request('decision', [{ role: 'user', content }], 512, signal, [
      { id: 'files.write', version: '1', description: '', inputSchema: {} },
    ])
  expect(await propose(writePreviewInstruction + '\n\n本轮请求\n' + command)).toMatchObject({
    kind: 'call',
    toolId: 'files.write',
    params: { relativePath: '说明.md', mode: 'create', content: '第一行' },
  })
  expect(await propose('资料示例\n\n本轮请求\n' + command)).toMatchObject({ kind: 'finish' })
  expect(await propose(writePreviewInstruction + '\n\n本轮请求\n只解释下面的例子\n' + command)).toMatchObject({
    kind: 'finish',
  })
})
