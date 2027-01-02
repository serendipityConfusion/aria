import { afterAll, expect, test } from 'vitest'
import { traceTextLimit } from '@aria/contracts/trace-text'
import { testDatabase } from '../../../platform/testing.js'
import type { ModelInput } from '../contract/index.js'
import { modelMigrations, Models } from './models.js'
import { anthropicProvider, openAIProvider, responsesProvider, type Provider } from './provider.js'
import { ReasoningBuffer } from './trace.js'

const db = await testDatabase(modelMigrations)
afterAll(() => db.close())
const input = (provider: Provider): ModelInput => ({
  ref: { userId: 'owner', assistantId: 'main', conversationId: crypto.randomUUID(), profileId: provider.profileId },
  maxOutputTokens: 1024,
  taskId: 'task',
  stepId: 'step',
  signal: new AbortController().signal,
  tools: [],
  manifest: {
    purpose: 'decision',
    templateVersion: '1',
    throughMessageSeq: 1,
    messageSeqs: [1],
    factsHash: '',
    toolVersions: [],
    resultRefs: [],
    runtime: {},
    contentHash: '',
  },
  messages: [
    { role: 'system', content: 'private instructions' },
    { role: 'user', content: 'private prompt' },
  ],
})
const answer = { text: '完成' }
const tool = { name: 'aria_finish', arguments: JSON.stringify(answer) }
const sse = (...events: object[]) =>
  new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
const chat = (reasoning_content: string) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          reasoning_content,
          reasoning: 'ignored',
          tool_calls: [{ id: 'call', type: 'function', function: tool }],
        },
      },
    ],
  })
async function run(provider: Provider, expected: string, summary = false) {
  const models = new Models(db, provider)
  const request = input(provider)
  const preview: string[] = []
  const result = await models.decide({ ...request, onPreview: (text) => preview.push(text) })
  const rows = await models.search(request.ref)
  const last = rows.at(-1)!
  expect(result).toEqual({ kind: 'finish', text: answer.text, requestId: last.requestId })
  expect(JSON.stringify([preview, rows])).not.toContain(expected)
  const detail = await models.detail(request.ref, last.requestId!)
  const kind = summary ? 'summary' : 'text'
  expect(last).toMatchObject({ hasTrace: true, reasoningKind: kind })
  expect(detail).toEqual({ reasoning: { kind, text: expected } })
  return { models, scope: request.ref, rows, id: last.requestId! }
}

test('直连 Chat 的思考只在请求明细中可见，按用户、助手和会话隔离，随会话删除', async () => {
  const p = openAIProvider('fixture', 'model', async () => chat('核对时区'))
  const { models, scope, id } = await run(p, '核对时区')
  for (const key of ['userId', 'assistantId', 'conversationId']) {
    await expect(models.detail({ ...scope, [key]: 'other' }, id)).rejects.toThrow('NOT_FOUND')
  }
  const log = await db.sql().query('SELECT * FROM model_requests WHERE id=$1', [id])
  expect(JSON.stringify(log.rows)).not.toMatch(/核对时区|private|完成/)
  await db.transaction(() => models.removeConversation(scope))
  expect((await db.sql().query('SELECT * FROM model_trace_details WHERE request_id=$1', [id])).rows).toEqual([])
})

test('Chat 流式思考按尝试分开，失败的半条输出不会混入成功重试', async () => {
  let attempt = 0
  const chunk = (delta: object, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
  })
  const p = openAIProvider('fixture', 'model', async () =>
    ++attempt === 1
      ? sse(chunk({ reasoning_content: 'discarded' }, 'length'))
      : sse(
          chunk({ reasoning_content: '上海' }),
          chunk({ reasoning: '时区' }),
          chunk({ tool_calls: [{ index: 0, type: 'function', id: 'call', function: tool }] }, 'tool_calls'),
        ),
  )
  const { rows, models, scope } = await run(p, '上海时区')
  expect(rows).toMatchObject([
    { status: 'failed', hasTrace: false },
    { status: 'succeeded', hasTrace: true },
  ])
  await expect(models.detail(scope, rows[0]!.requestId!)).rejects.toThrow('NOT_FOUND')
})

test.each([true, false])('Anthropic 仅采集公开 thinking 块，不读取签名或遮蔽块，流式 %s', async (stream) => {
  const use = { type: 'tool_use', id: 'call', name: tool.name, input: answer }
  const p = anthropicProvider('fixture', 'model', async () =>
    stream
      ? sse(
          { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '公开内容' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '第二段' } },
          { type: 'content_block_stop', index: 1 },
          { type: 'content_block_start', index: 2, content_block: use },
          { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: tool.arguments } },
          { type: 'content_block_stop', index: 2 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
          { type: 'message_stop' },
        )
      : Response.json({
          stop_reason: 'tool_use',
          content: [
            { type: 'redacted_thinking', data: 'private' },
            { type: 'thinking', thinking: '公开内容', signature: 'private' },
            { type: 'thinking', thinking: '第二段' },
            use,
          ],
        }),
  )
  await run(p, '公开内容\n\n第二段')
})

test.each(['json', 'delta', 'final'])('Responses 只记录 summary_text，完成时不重复合并分片 %s', async (type) => {
  const response = {
    status: 'completed',
    output: [
      {
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: 'private' }],
        encrypted_content: 'private',
        summary: type === 'delta' ? [] : [{ type: 'summary_text', text: '最终摘要' }],
      },
      { type: 'function_call', call_id: 'call', ...tool },
    ],
  }
  const p = responsesProvider('fixture', 'model', async () =>
    type === 'json'
      ? Response.json(response)
      : sse(
          { type: 'response.reasoning_summary_text.delta', delta: '分', output_index: 0, summary_index: 0 },
          { type: 'response.reasoning_summary_text.delta', delta: '片', output_index: 0, summary_index: 0 },
          { type: 'response.reasoning_summary_text.done', text: '分片', output_index: 0, summary_index: 0 },
          { type: 'response.reasoning_text.delta', delta: 'private' },
          { type: 'response.completed', response },
        ),
  )
  await run(p, type === 'delta' ? '分片' : '最终摘要', true)
})

test('敏感字段跨分片时整体隐藏，限制长度和元数据，不保存工具原参或回复正文', () => {
  const trace = new ReasoningBuffer()
  trace.add('授权 API_')
  trace.add('KEY=private')
  const call = { kind: 'call', toolId: 'files.read', providerCallId: 'private', params: { path: 'private' } } as const
  expect(trace.detail(call)).toEqual({
    reasoning: { kind: 'hidden', text: '已隐藏敏感内容' },
    output: { kind: 'call', tools: ['files.read'] },
  })
  const empty = new ReasoningBuffer()
  expect(empty.detail({ kind: 'finish', text: 'private' })).toBeNull()
  const long = new ReasoningBuffer()
  long.add('好'.repeat(traceTextLimit - 1) + '😀')
  const thought = long.detail({ kind: 'selection', indices: [5] })!.reasoning!
  expect(thought.truncated).toBe(true)
  expect(thought.text.isWellFormed()).toBe(true)
  expect(thought.text.length).toBeLessThanOrEqual(traceTextLimit)
})

test('服务端最终摘要分段覆盖草稿，多段不重复，忽略空分片和隐藏标记', () => {
  const trace = new ReasoningBuffer()
  trace.summaryDelta('草稿', 0, 0)
  trace.summaryDelta('第一段', 0, 0, true)
  trace.summaryDelta('', 0, 1)
  trace.summaryDelta('第二段', 0, 1, true)
  const result = { kind: 'finish', text: '回答' } as const
  expect(trace.detail(result)?.reasoning?.text).toBe('第一段\n\n第二段')
  trace.add('<!--aria-abc:ignore-->')
  expect(trace.detail(result)?.reasoning).toEqual({ kind: 'hidden', text: '已隐藏敏感内容' })
})
