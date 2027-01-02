import { afterAll, beforeAll, expect, test } from 'vitest'
import { createRuntime } from '@aria/assistant-core'
import { checkPackage } from '@aria/assistant-core/distribution/sdk'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import type { Scope } from '@aria/assistant-core/platform/scope'

const db = await testDatabase()
const owner = { userId: 'owner', assistantId: 'main' }
let request: Provider['request'] = demoProvider.request
const provider: Provider = { ...demoProvider, request: (...args) => request(...args) }
const runtime = await createRuntime(db, provider, '../../plugins')
const { commands, queries, log } = runtime
const create = async (): Promise<Scope> => ({ ...owner, conversationId: await commands.create(owner) })
const send = async (scope: Scope, text: string, id: string = crypto.randomUUID()) => {
  const receipt = await commands.submit(scope, id, text)
  await runtime.idle()
  return receipt
}
beforeAll(() => runtime.start())
afterAll(async () => {
  await runtime.stop()
  await db.close()
})

test('默认创建插件技能可自动匹配或手动指定，演示回复中的源码包可直接校验', async () => {
  const scope = await create()
  await send(scope, '帮我创建一个插件，从会议记录中提取决议')
  const result = await queries.snapshot(scope)
  expect(result.task).toMatchObject({ status: 'completed', skill: { id: 'plugin.create' } })
  const source = result.messages.at(-1)?.content.match(/```json\n([\s\S]*?)\n```/)?.[1]
  const pkg = JSON.parse(source!)
  for (const target of ['registry', 'desktop'] as const)
    expect(await checkPackage(pkg, target)).toMatchObject({ compatible: true, references: [] })
  await send(scope, '/skill plugin.create')
  await send(scope, '整理成简短清单')
  expect((await queries.snapshot(scope)).task?.skill?.id).toBe('plugin.create')
})

test('插件追问支持选择和自由补充，续答后不保留选项，没有目录时仅提供草稿', async () => {
  const scope = await create()
  const first = await send(scope, '帮我创建一个插件')
  expect((await queries.snapshot(scope)).task).toMatchObject({
    status: 'waiting_input',
    inputChoices: ['JSON 插件包', '分文件源码'],
  })
  await send(scope, '分文件源码')
  const result = await queries.snapshot(scope)
  expect(result.task).toMatchObject({ taskId: first.taskId, status: 'completed' })
  expect(result.task).not.toHaveProperty('inputChoices')
  expect(result.messages.at(-1)?.content).toContain('```yaml')
  await send(scope, '创建插件')
  await send(scope, '提取会议决议，保存为 notes.json')
  const draft = await queries.snapshot(scope)
  expect(draft.task?.status).toBe('completed')
  expect(draft.messages.at(-1)?.content).toContain('尚未写入')
  expect(draft.events.some((e) => e.type === 'tool.dispatched')).toBe(false)
})

test('邮件追问，重读快照后补充仍完成相同任务，按游标回放', async () => {
  const scope = await create()
  const first = await send(scope, '帮我润色邮件', 'first')
  const waiting = await queries.snapshot(scope)
  expect(waiting.task).toMatchObject({ taskId: first.taskId, status: 'waiting_input', skill: { id: 'writing.polish' } })
  expect(waiting.messages[1]?.content).toContain('原文')
  const replay = await send(scope, '帮我润色邮件', 'first')
  expect(replay).toEqual(first)
  await expect(commands.submit(scope, 'first', '不同')).rejects.toThrow('ID_REUSED')
  const next = await send(scope, '明天把数据发给我。')
  expect(next.taskId).toBe(first.taskId)
  const result = await queries.snapshot(scope)
  expect(result.task).toMatchObject({ taskId: first.taskId, status: 'completed' })
  expect(result.messages).toHaveLength(4)
  expect(result.messages[3]?.content).toContain('明天')
  const events = await queries.events(scope, waiting.lastEventSeq)
  expect(events[0]?.seq).toBe(waiting.lastEventSeq + 1)
  expect(events.at(-1)?.type).toBe('turn.ended')
  expect(result.events.filter((e) => e.type === 'task.completed')).toHaveLength(1)
  expect(await queries.events(scope, result.lastEventSeq)).toEqual([])
  await expect(queries.events(scope, result.lastEventSeq + 1)).rejects.toThrow('CURSOR_INVALID')
  expect((await queries.list(owner))[0]?.conversationId).toBe(scope.conversationId)
})
test('普通问答未命中，无工具，模型记录按归属隔离且不写正文', async () => {
  const scope = await create()
  await send(scope, '为什么天空是蓝色的？')
  const snap = await queries.snapshot(scope)
  expect(snap.task?.mode).toBe('general')
  expect(snap.messages.at(-1)?.content).toContain('散射')
  expect(snap.events.some((e) => e.data.mode === 'general')).toBe(true)
  const calls = await log.search(scope)
  expect(calls.map((c) => c.purpose)).toEqual(['intent', 'decision'])
  expect(calls[1]).toMatchObject({ messageSeqs: [1], destination: 'local', action: 'finish', toolVersions: [] })
  const rows = await db.sql().query('select * from model_requests where conversation_id=$1', [scope.conversationId])
  expect(JSON.stringify(rows.rows)).not.toContain('天空')
  const other = { ...scope, userId: 'other' }
  expect(await log.search(other)).toEqual([])
  await expect(queries.snapshot(other)).rejects.toThrow('NOT_FOUND')
  await expect(commands.submit(other, 'a', '消息')).rejects.toThrow('NOT_FOUND')
})
test('命令不会进入聊天历史，禁止指定不存在的技能', async () => {
  const scope = await create()
  await send(scope, '/compact')
  await expect(commands.submit(scope, 's', '/skill missing.skill')).rejects.toThrow('SKILL_UNAVAILABLE')
  await send(scope, '/skill writing.polish')
  expect(await log.search(scope)).toHaveLength(0)
  await send(scope, '明天把报表给我')
  expect((await queries.snapshot(scope)).task?.mode).toBe('skill')
  await send(scope, '帮我润色邮件')
  await send(scope, '/new')
  const snap = await queries.snapshot(scope)
  expect(snap.task?.status).toBe('cancelled')
  expect(snap.messages.some((m) => m.content.startsWith('/'))).toBe(false)
})
test('执行中补充先入库，丢弃尚未提交的旧决策，只生成一条回复', async () => {
  const scope = await create()
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  let count = 0
  request = async (...args) => {
    if (args[0] === 'decision' && count++ === 0) {
      start.resolve()
      await release.promise
    }
    return demoProvider.request(...args)
  }
  try {
    const a = await commands.submit(scope, 'a', '帮我润色邮件')
    await start.promise
    const b = await commands.submit(scope, 'b', '明天把报告发给我。')
    expect(b.taskId).toBe(a.taskId)
    release.resolve()
    await runtime.idle()
    const snap = await queries.snapshot(scope)
    expect(snap.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(snap.messages[2]?.content).toContain('报告')
    expect(snap.task?.status).toBe('completed')
  } finally {
    release.resolve()
    request = demoProvider.request
  }
})
test('停止立即取消进行中的模型调用且不会提交迟到回复', async () => {
  const scope = await create()
  const start = Promise.withResolvers<void>()
  request = async (_purpose, _messages, _max, signal) => {
    start.resolve()
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )
  }
  try {
    await commands.submit(scope, 'a', '你好')
    await start.promise
    await send(scope, '/stop')
    const snap = await queries.snapshot(scope)
    expect(snap.task?.status).toBe('cancelled')
    expect(snap.messages).toHaveLength(1)
    expect((await log.search(scope))[0]?.status).toBe('cancelled')
  } finally {
    request = demoProvider.request
  }
})
test('格式异常有限重试，失败仍有结束事件，无原始错误内容', async () => {
  const scope = await create()
  request = async () => {
    throw new Error('INVALID_RESPONSE')
  }
  try {
    await send(scope, '您好')
    expect((await queries.snapshot(scope)).task?.status).toBe('failed')
    expect((await log.search(scope)).map((c) => c.attempt)).toEqual([1, 2])
  } finally {
    request = demoProvider.request
  }
})

test('首次意图识别中补充正文，检索同时参考原始指令', async () => {
  const scope = await create()
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  request = async (...args) => {
    if (args[0] === 'intent') {
      start.resolve()
      await release.promise
    }
    return demoProvider.request(...args)
  }
  try {
    await commands.submit(scope, 'a', '帮我润色邮件')
    await start.promise
    await commands.submit(scope, 'b', '明天把报表给我。')
    release.resolve()
    await runtime.idle()
    const snap = await queries.snapshot(scope)
    expect(snap.task?.mode).toBe('skill')
    expect(snap.messages.at(-1)?.content).toContain('报表')
  } finally {
    release.resolve()
    request = demoProvider.request
  }
})

test('指定的技能只作用于当前任务，下一个新目标重新检索', async () => {
  const scope = await create()
  await send(scope, '/skill writing.polish')
  await send(scope, '帮我润色邮件')
  const waiting = await queries.snapshot(scope)
  expect(waiting.task?.status).toBe('waiting_input')
  await send(scope, '为什么天空是蓝色的？')
  const snap = await queries.snapshot(scope)
  expect(snap.task?.taskId).not.toBe(waiting.task?.taskId)
  expect(snap.task?.mode).toBe('general')
  expect(snap.events.some((e) => e.type === 'task.cancelled' && e.taskId === waiting.task?.taskId)).toBe(true)
})

test('处理时重启，待办重新领取，旧请求有中断记录，结果只提交一次', async () => {
  const start = Promise.withResolvers<void>()
  const local = await testDatabase()
  const a = await createRuntime(
    local,
    {
      ...demoProvider,
      async request(_p, _m, _n, signal) {
        start.resolve()
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      },
    },
    '../../plugins',
  )
  await a.start()
  const scope = { ...owner, conversationId: await a.commands.create(owner) }
  const first = await a.commands.submit(scope, 'a', '润色邮件')
  await start.promise
  await a.stop()
  const b = await createRuntime(local, demoProvider, '../../plugins')
  try {
    await b.start()
    await b.idle()
    const snap = await b.queries.snapshot(scope)
    expect(snap.messages).toHaveLength(2)
    expect(snap.task).toMatchObject({ taskId: first.taskId, status: 'waiting_input' })
    expect(snap.events.some((e) => e.data.reason === 'INTERRUPTED')).toBe(true)
    expect(await b.commands.submit(scope, 'a', '润色邮件')).toEqual(first)
  } finally {
    await b.stop()
    await local.close()
  }
})

test('单条消息换题后，重放返回最终实际处理这条消息的任务 ID', async () => {
  const scope = await create()
  await send(scope, '帮我润色邮件')
  await send(scope, '为什么天空是蓝色的？', 'change')
  const snap = await queries.snapshot(scope)
  const replay = await send(scope, '为什么天空是蓝色的？', 'change')
  expect(replay.taskId).toBe(snap.task?.taskId)
})

test.each([undefined, 2])('连续补充共用原步数上限 %s，到限暂停，继续时处理最后一次补充', async (stepLimit) => {
  const scope = await create()
  const limit = stepLimit ?? 8
  let calls = 0
  request = async (...args) => {
    if (args[0] === 'intent' && ++calls <= limit)
      await commands.submit(scope, 'extra' + calls, '补充' + calls, undefined, 0, undefined, undefined, {
        stepLimit: 128,
      })
    return demoProvider.request(...args)
  }
  try {
    const first = await commands.submit(
      scope,
      'first',
      '你好',
      undefined,
      0,
      undefined,
      undefined,
      stepLimit ? { stepLimit } : {},
    )
    await runtime.idle()
    const result = await queries.snapshot(scope)
    expect(calls).toBe(limit)
    expect(result.task).toMatchObject({ status: 'waiting_input', stepBudget: { used: limit, limit } })
    expect(result.events.filter((e) => e.type === 'turn.started')).toHaveLength(1)
    expect(result.events.filter((e) => e.type === 'turn.ended')).toHaveLength(1)
    await commands.submit(scope, 'resume', '/continue', undefined, 0, undefined, undefined, {
      continueId: result.task!.stepBudget!.continueId!,
    })
    await runtime.idle()
    const done = await queries.snapshot(scope)
    expect(calls).toBe(limit + 1)
    expect(done.task).toMatchObject({ taskId: first.taskId, status: 'completed' })
    expect(done.events.findLast((e) => e.type === 'turn.started')?.data.through).toBe(limit + 1)
  } finally {
    request = demoProvider.request
  }
})

test('OpenAI 适配器接收技能说明、原文和追问，模型请求元数据记录实际接收方和用量', async () => {
  const { openAIProvider } = await import('@aria/assistant-core/providers')
  const bodies: Array<{ messages: Array<{ role: string; content: string }>; tools: unknown[] }> = []
  const provider = openAIProvider('unused-test-value', 'example-model', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    const index = bodies.length
    const name = index % 2 ? 'aria_intent' : index === 2 ? 'aria_ask' : 'aria_finish'
    const args =
      index % 2
        ? { keywords: ['邮件润色'], relation: index === 1 ? 'new' : 'continue' }
        : { text: index === 2 ? '请提供原文。' : '请您明天发给我。' }
    return Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id: 'c', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
      usage: { prompt_tokens: 109, completion_tokens: 18 },
    })
  })
  const local = await testDatabase()
  const r = await createRuntime(local, provider, '../../plugins')
  await r.start()
  try {
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, '1', '请帮忙调整措辞')
    await r.idle()
    await r.commands.submit(scope, '2', '明天发给我。')
    await r.idle()
    expect(bodies).toHaveLength(4)
    expect(bodies[0]?.messages.some((m) => m.content.includes('技能说明（writing'))).toBe(false)
    expect(bodies[3]?.messages.some((m) => m.content.includes('技能说明（writing.polish'))).toBe(true)
    expect(bodies[3]?.messages.slice(-2)).toEqual([
      { role: 'assistant', content: '请提供原文。' },
      { role: 'user', content: '明天发给我。' },
    ])
    expect((await r.log.search(scope)).at(-1)).toMatchObject({
      destination: 'api.openai.com',
      inputTokens: 109,
      outputTokens: 18,
      action: 'finish',
      messageSeqs: [1, 2, 3],
    })
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('请您明天发给我。')
  } finally {
    await r.stop()
    await local.close()
  }
})

test('重启切换模型入口时不自动将未完成的本地对话发往新入口', async () => {
  const local = await testDatabase()
  const a = await createRuntime(local, demoProvider, '../../plugins')
  await a.stop()
  const scope = { ...owner, conversationId: await a.commands.create(owner) }
  await a.commands.submit(scope, 'first', '本地草稿')
  let called = false
  const b = await createRuntime(
    local,
    {
      ...demoProvider,
      profileId: 'openai',
      async request(...args) {
        called = true
        return demoProvider.request(...args)
      },
    },
    '../../plugins',
  )
  try {
    await b.start()
    await b.idle()
    expect(called).toBe(false)
    const snap = await b.queries.snapshot(scope)
    expect(snap.task?.status).toBe('waiting_input')
    expect(snap.events.some((e) => e.data.reason === 'PROFILE_CHANGED')).toBe(true)
    await b.commands.submit(scope, 'resume', '请继续处理')
    await b.idle()
    expect(called).toBe(true)
  } finally {
    await b.stop()
    await local.close()
  }
})
