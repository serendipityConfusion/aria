import { once } from 'node:events'
import { createServer } from 'node:http'
import { runWorkspace } from '@aria/assistant-core/workspace'
import type { StepOptions } from '@aria/contracts'
import { configuredProvider } from '@aria/assistant-core/config'
import { afterAll, expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'

const db = await testDatabase()
afterAll(() => db.close())
const plugins = ['clock', 'weather', 'writing']
const root = '../../plugins'
async function chat(r: Runtime, text: string) {
  await r.start()
  const scope = { ...owner, conversationId: await r.commands.create(owner) }
  await r.commands.submit(scope, 'm1', text)
  await r.idle()
  return scope
}
test('城市时间经真实只读执行器和二次决策返回，时间线与审计不含参数或模型正文', async () => {
  const r = await createRuntime(db, demoProvider, root, plugins)
  try {
    const s = await chat(r, '现在上海几点了？')
    const snap = await r.queries.snapshot(s)
    expect(snap.task).toMatchObject({ status: 'completed', skill: { id: 'clock.city' } })
    expect(snap.messages.at(-1)?.content).toMatch(/上海.*\d\d:\d\d/)
    const calls = snap.events.filter((e) => e.type.startsWith('tool.'))
    expect(calls.map((e) => e.type)).toEqual(['tool.call', 'tool.attempt', 'tool.result'])
    expect(calls[2]?.data).toMatchObject({ toolId: 'clock.now', status: 'succeeded', attempt: 1 })
    const log = await r.log.search(s)
    expect(log.map((x) => x.action)).toEqual(['intent', 'call', 'finish'])
    expect(new Set(log.map((x) => x.requestId)).size).toBe(3)
    expect((await r.log.search(s)).map((x) => x.requestId)).toEqual(log.map((x) => x.requestId))
    expect(log[1]?.stepId).toBe(calls[0]?.stepId)
    expect(calls[0]?.data.requestId).toBe(log[1]?.requestId)
    expect(await r.log.detail(s, log[1]!.requestId!)).toEqual({ output: { kind: 'call', tools: ['clock.now'] } })
    expect(snap.events.findLast((e) => e.type === 'step.completed')?.data).toMatchObject({
      action: 'finish',
      requestId: log[2]?.requestId,
      messageSeq: snap.messages.at(-1)?.seq,
    })
    expect(log.at(-1)).toMatchObject({
      toolVersions: ['clock.now@1.0.0'],
      resultRefs: [{ callId: calls[0]!.data.callId, attempt: 1 }],
    })
    const audit = await r.audit.search(s)
    expect(audit.map((a) => a.event)).toEqual(['tool.allowed', 'tool.dispatched', 'tool.succeeded'])
    expect(await r.audit.search({ ...s, userId: 'else' })).toEqual([])
    expect(JSON.stringify({ audit, calls, log })).not.toContain('上海')
    expect(JSON.stringify(audit)).not.toContain('city')
  } finally {
    await r.stop()
  }
})
test('步数用完后保留任务和工具结果，重启后显式继续，不重发消息或重复派发', async () => {
  let r = await createRuntime(db, demoProvider, root, plugins)
  try {
    await r.start()
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    const submit = (id: string, text: string, options?: StepOptions) =>
      r.commands.submit(scope, id, text, undefined, 0, undefined, undefined, options)
    const original = await submit('first', '现在上海几点了？', { stepLimit: 1 })
    await r.idle()
    const paused = await r.queries.snapshot(scope)
    expect(paused.task).toMatchObject({
      taskId: original.taskId,
      status: 'waiting_input',
      retryAvailable: false,
      stepBudget: { used: 1, limit: 1, continueId: expect.any(String) },
    })
    expect(paused.events.some((e) => e.type === 'task.failed')).toBe(false)
    expect(paused.events.find((e) => e.type === 'task.waiting_input')?.data).toMatchObject({
      reason: 'STEP_LIMIT',
      limit: 1,
    })
    const continueId = paused.task!.stepBudget!.continueId!
    await r.stop()
    r = await createRuntime(db, demoProvider, root, plugins)
    await r.start()
    await r.idle()
    expect((await r.queries.snapshot(scope)).task).toEqual(paused.task)
    await expect(submit('retry', '/retry')).rejects.toThrow('RETRY_UNAVAILABLE')
    await expect(submit('missing', '/continue')).rejects.toThrow('INVALID_MESSAGE')
    await expect(submit('arg', '/continue 8')).rejects.toThrow('INVALID_MESSAGE')
    await expect(submit('wrong', '北京几点', { continueId })).rejects.toThrow('INVALID_MESSAGE')
    await expect(submit('skill', '/skill writing.polish')).rejects.toThrow('RETRY_UNAVAILABLE')
    await expect(submit('stale', '/continue', { continueId: 'stale' })).rejects.toThrow('STALE_REVISION')
    const next = { stepLimit: 1, continueId }
    const receipt = await submit('resume', '/continue', next)
    expect(receipt).toEqual({ taskId: original.taskId, messageSeq: null })
    expect(await submit('resume', '/continue', next)).toEqual(receipt)
    await expect(submit('resume', '/continue', { ...next, stepLimit: 2 })).rejects.toThrow('ID_REUSED')
    await r.idle()
    const result = await r.queries.snapshot(scope)
    expect(result.task).toMatchObject({ taskId: original.taskId, status: 'completed' })
    expect(result.task?.stepBudget).toBeUndefined()
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(result.messages.at(-1)?.content).toMatch(/上海.*\d\d:/)
    expect(result.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(1)
    expect(new Set(result.events.filter((e) => e.type === 'step.started').map((e) => e.stepId)).size).toBe(2)
    expect((await r.log.search(scope)).map((x) => x.action)).toEqual(['intent', 'call', 'finish'])
  } finally {
    await r.stop()
  }
})
test('每次继续只放行新设定的步数，旧按钮不能继续下一段或已结束的任务', async () => {
  const cities = ['北京', '上海', '伦敦']
  const r = await createRuntime(
    db,
    {
      ...demoProvider,
      async request(...args) {
        if (args[0] === 'decision') {
          const city = cities[args[1].filter((m) => m.role === 'tool').length]
          if (city)
            return {
              kind: 'call',
              providerCallId: 'clock-' + cities.indexOf(city),
              toolId: 'clock.now',
              params: { city },
            }
        }
        return demoProvider.request(...args)
      },
    },
    root,
    plugins,
  )
  try {
    await r.start()
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    const submit = (id: string, text: string, options?: StepOptions) =>
      r.commands.submit(scope, id, text, undefined, 0, undefined, undefined, options)
    for (const stepLimit of [0, 129, -1, 1.5, '2', null]) {
      await expect(submit('bad', '北京几点', { stepLimit: stepLimit as number })).rejects.toThrow('INVALID_MESSAGE')
    }
    await submit('first', '北京几点', { stepLimit: 1 })
    await r.idle()
    const first = (await r.queries.snapshot(scope)).task!.stepBudget!.continueId!
    await submit('second', '/continue', { continueId: first, stepLimit: 2 })
    await r.idle()
    const paused = await r.queries.snapshot(scope)
    expect(paused.task?.stepBudget).toMatchObject({ used: 2, limit: 2 })
    expect(paused.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(3)
    const second = paused.task!.stepBudget!.continueId!
    expect(second).not.toEqual(first)
    await expect(submit('stale', '/continue', { continueId: first })).rejects.toThrow('STALE_REVISION')
    await submit('stop', '/stop')
    await expect(submit('late', '/continue', { continueId: second })).rejects.toThrow('STALE_REVISION')
    const stopped = await r.queries.snapshot(scope)
    expect(stopped.task?.status).toBe('cancelled')
    expect(stopped.task?.stepBudget).toBeUndefined()
  } finally {
    await r.stop()
  }
})
test('本机和远端工作区均支持默认 8 步暂停、自定义超过 8 步及新消息替换暂停任务', async () => {
  const cities = ['北京', '上海', '深圳', '广州', '香港', '伦敦', '东京', '巴黎']
  const r = await createRuntime(
    db,
    {
      ...demoProvider,
      async request(...args) {
        if (args[0] !== 'decision') return demoProvider.request(...args)
        const city = cities[args[1].filter((m) => m.role === 'tool').length]
        return city
          ? { kind: 'call', providerCallId: 'clock-' + cities.indexOf(city), toolId: 'clock.now', params: { city } }
          : { kind: 'finish', text: '全部查询完成' }
      },
    },
    root,
    plugins,
  )
  try {
    await r.start()
    for (const remote of [false, true]) {
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      const send = async (clientMessageId: string, text: string, options?: StepOptions) => {
        await runWorkspace(
          r,
          scope.userId,
          {
            assistant: scope.assistantId,
            url: 'conversations/' + scope.conversationId + '/messages',
            method: 'POST',
            modelRouteId: r.modelFor(scope.assistantId).modelRouteId,
            body: { clientMessageId, text, ...options },
          },
          remote,
        )
        await r.idle()
        return r.queries.snapshot(scope)
      }
      const paused = await send('first', '北京几点')
      expect(paused.task?.stepBudget).toMatchObject({ used: 8, limit: 8 })
      const continueId = paused.task!.stepBudget!.continueId!
      expect((await send('summary', '/compact')).task?.stepBudget?.continueId).toBe(continueId)
      const done = await send('continue', '/continue', { continueId, stepLimit: 1 })
      expect(done.messages.at(-1)?.content).toBe('全部查询完成')
      const before = await send('another', '现在上海几点？', { stepLimit: 1 })
      expect(before.task?.stepBudget).toMatchObject({ used: 1, limit: 1 })
      const after = await send('replace', '伦敦几点？', { stepLimit: 128 })
      expect(after.task?.taskId).not.toBe(before.task?.taskId)
      expect(after.events.some((e) => e.type === 'task.cancelled' && e.taskId === before.task?.taskId)).toBe(true)
      expect(after.task?.status).toBe('completed')
      expect(after.messages.at(-1)?.content).toBe('全部查询完成')
    }
  } finally {
    await r.stop()
  }
})
test('技能追问后补充城市，未绑定工具不向外部服务派发', async () => {
  const r = await createRuntime(db, demoProvider, root, plugins)
  try {
    const s = await chat(r, '世界时钟')
    const first = await r.queries.snapshot(s)
    expect(first.task?.status).toBe('waiting_input')
    await r.commands.submit(s, 'm2', '伦敦')
    await r.idle()
    const after = await r.queries.snapshot(s)
    expect(after.task?.taskId).toBe(first.task?.taskId)
    expect(after.messages.at(-1)?.content).toMatch(/伦敦.*\d\d:/)
    await r.commands.submit(s, 'm3', '北京天气怎么样')
    await r.idle()
    const blocked = await r.queries.snapshot(s)
    expect(blocked.events.some((e) => e.data.reason === 'PERMISSION_DENIED')).toBe(true)
    const denied = (await r.audit.search(s)).at(-1)!
    expect(denied.event).toBe('tool.denied')
    expect(blocked.events.find((e) => e.type === 'tool.denied')?.data).toMatchObject({
      toolId: 'weather.query',
      code: 'PERMISSION_DENIED',
      callId: denied.callId,
    })
    expect(blocked.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(1)
  } finally {
    await r.stop()
  }
})
test('模型提议非法参数、注入身份、跨技能调用时，拒绝且留下唯一结果', async () => {
  for (const [toolId, params] of [
    ['clock.now', { city: '北京', userId: 'other' }],
    ['weather.query', { city: '北京' }],
    ['clock.now', { city: 'not supported' }],
  ] as const) {
    const provider: Provider = {
      ...demoProvider,
      async request(...args) {
        if (args[0] === 'decision') return { kind: 'call', providerCallId: 'test', toolId, params }
        return demoProvider.request(...args)
      },
    }
    const r = await createRuntime(db, provider, root, plugins)
    try {
      const s = await chat(r, '北京现在几点')
      const snap = await r.queries.snapshot(s)
      const calls = snap.events.filter((e) => e.type.startsWith('tool.'))
      expect(calls.map((e) => e.type)).toEqual(['tool.call', 'tool.result'])
      expect(calls[1]!.data).toMatchObject({ status: 'failed', code: 'INVALID_INPUT' })
      expect((await r.audit.search(s)).at(-1)).toMatchObject({ event: 'tool.denied' })
      expect(JSON.stringify(snap.events)).not.toContain('other')
      const detail = await r.queries.toolCall(s, String(calls[0]!.data.callId))
      expect(detail).toMatchObject({
        params: null,
        result: null,
        attempts: [],
        status: 'failed',
        code: 'INVALID_INPUT',
      })
      expect(JSON.stringify(detail)).not.toContain('other')
    } finally {
      await r.stop()
    }
  }
})
test('工具成功后汇总失败可原任务重试，不重复派发', async () => {
  let broke = true
  const p: Provider = {
    ...demoProvider,
    async request(...args) {
      if (broke && args[1].some((m) => m.role === 'tool')) throw Error('UNAVAILABLE')
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, p, root, plugins)
  try {
    const s = await chat(r, '纽约现在几点')
    const before = await r.queries.snapshot(s)
    expect(before.task?.status).toBe('waiting_input')
    broke = false
    await r.commands.submit(s, 'retry', '/retry')
    await r.idle()
    const snap = await r.queries.snapshot(s)
    expect(snap.task).toMatchObject({ taskId: before.task?.taskId, status: 'completed' })
    expect(snap.messages.at(-1)?.content).toMatch(/纽约.*\d\d:/)
    expect(snap.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(1)
  } finally {
    await r.stop()
  }
})
test('没有审计就不派发', async () => {
  const r = await createRuntime(db, demoProvider, root, plugins)
  await db.exec('CREATE RULE no_dispatch AS ON INSERT TO audit_events DO INSTEAD NOTHING')
  try {
    const s = await chat(r, '上海几点')
    const snap = await r.queries.snapshot(s)
    expect(snap.events.some((e) => e.data.reason === 'AUDIT_FAILED')).toBe(true)
    expect(snap.events.some((e) => e.type === 'tool.attempt')).toBe(false)
  } finally {
    await db.exec('DROP RULE no_dispatch ON audit_events')
    await r.stop()
  }
})

const goodWeather = () => Response.json({ current: { time: '2026-12-13T09:00', temperature_2m: 10, weather_code: 1 } })
const bound = ['clock.now', 'weather.query']
for (const format of ['openai', 'anthropic'] as const) {
  test.each([
    { keyword: '世界时钟', tool: 'clock.now', expected: { zone: 'Europe/Paris' } },
    { keyword: '实时天气', tool: 'weather.query', expected: { temperature: 10, condition: '多云或阴' } },
  ])(format + ' 通过本机网关完成检索、$tool 读取、回传和汇总', async ({ keyword, tool, expected }) => {
    const requests: { messages: any[] }[] = []
    const gateway = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      const i = requests.length
      const name = i === 1 ? 'aria_intent' : i === 2 ? 'tool_1' : 'aria_finish'
      const args =
        i === 1
          ? { relation: 'new', keywords: [keyword] }
          : i === 2
            ? { city: '巴黎' }
            : { text: '已查到巴黎的' + keyword }
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify(
          format === 'openai'
            ? {
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      tool_calls: [
                        { id: 'supplied', type: 'function', function: { name, arguments: JSON.stringify(args) } },
                      ],
                    },
                  },
                ],
              }
            : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'supplied', name, input: args }] },
        ),
      )
    })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    const addr = gateway.address()
    if (!addr || typeof addr === 'string') throw Error('NO_TEST_PORT')
    const origin = 'http://127.0.0.1:' + addr.port
    const prefix = 'ARIA_' + format.toUpperCase()
    const provider = configuredProvider({
      ARIA_MODEL_MODE: format,
      ARIA_ALLOWED_PRIVATE_ORIGINS: origin,
      [prefix + '_BASE_URL']: origin + '/v1',
      [prefix + '_API_KEY']: 'test-key',
    })
    let weatherCalls = 0
    const r = await createRuntime(db, provider, root, plugins, {
      bindings: bound,
      weatherTransport: async () => {
        weatherCalls++
        return goodWeather()
      },
    })
    try {
      const s = await chat(r, '查一下巴黎')
      const snap = await r.queries.snapshot(s)
      expect(snap.task?.status).toBe('completed')
      expect(requests).toHaveLength(3)
      const last = requests[2]!.messages.at(-1)
      expect(format === 'openai' ? last.tool_call_id : last.content[0].tool_use_id).toBe('supplied')
      const result = JSON.parse(format === 'openai' ? last.content : last.content[0].content)
      expect(result).toMatchObject({ city: '巴黎', ...expected })
      expect(weatherCalls).toBe(tool === 'weather.query' ? 1 : 0)
      expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([
        { data: { toolId: tool, status: 'succeeded' } },
      ])
      expect(snap.events.find((e) => e.type === 'tool.result')?.data.callId).not.toBe('supplied')
      expect(JSON.stringify(await r.log.search(s))).not.toContain('test-key')
    } finally {
      await r.stop()
      gateway.close()
    }
  })
}

test('网关错误正文格式异常时记录失败，保留任务并允许重试', async () => {
  let offline = true
  const provider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (offline) throw { status: 503, error: { error: { message: { detail: 'private' } } } }
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, provider, root)
  try {
    const s = await chat(r, '查询东京时间')
    const before = await r.queries.snapshot(s)
    expect(before.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
    expect(await r.log.search(s)).toMatchObject([{ status: 'failed' }])
    expect(JSON.stringify(before.events)).not.toContain('private')
    offline = false
    await r.commands.submit(s, 'retry', '/retry')
    await r.idle()
    expect((await r.queries.snapshot(s)).task).toMatchObject({ status: 'completed', taskId: before.task?.taskId })
  } finally {
    await r.stop()
  }
})
test('超时停止后才重试，同一调用按 1→2 计数，事件可回放', async () => {
  let count = 0,
    stopped = false,
    overlap = false
  const r = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    toolPolicy: { defaults: { executionTimeoutMs: 35 } },
    weatherTransport: async (_, init) => {
      if (++count === 1)
        return new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => {
            stopped = true
            reject(Error('sensitive'))
          }),
        )
      overlap = !stopped
      return goodWeather()
    },
  })
  try {
    const s = await chat(r, '纽约天气')
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.status).toBe('completed')
    expect(snap.messages.at(-1)?.content).toContain('10 °C')
    const events = snap.events.filter((e) => e.type.startsWith('tool.'))
    expect(events.map((e) => e.type)).toEqual([
      'tool.call',
      'tool.attempt',
      'tool.retry',
      'tool.attempt',
      'tool.result',
    ])
    expect(events[2]!.data).toMatchObject({ code: 'TIMEOUT', phase: 'execution', delayMs: 1000, attempt: 1 })
    expect(events[4]!.data).toMatchObject({ attempt: 2, status: 'succeeded' })
    expect(new Set(events.map((e) => e.data.callId)).size).toBe(1)
    const detail = await r.queries.toolCall(s, String(events[0]!.data.callId))
    expect(detail).toMatchObject({
      params: { city: '纽约' },
      result: { city: '纽约', temperature: 10 },
      attempts: [
        { attempt: 1, code: 'TIMEOUT', phase: 'execution' },
        { attempt: 2, code: 'OK' },
      ],
    })
    expect(overlap).toBe(false)
    expect(count).toBe(2)
    expect(JSON.stringify(snap)).not.toContain('sensitive')
  } finally {
    await r.stop()
  }
})
test('读取中断后重启沿用固化次数，忽略重启后提高的上限，手动重试才重新派发', async () => {
  const start = Promise.withResolvers<void>()
  const a = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    toolPolicy: { defaults: { maxRetries: 0 } },
    weatherTransport: async (_, init) => {
      start.resolve()
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(Error())))
    },
  })
  await a.start()
  const scope = { ...owner, conversationId: await a.commands.create(owner) }
  await a.commands.submit(scope, 'a', '伦敦天气')
  await start.promise
  await a.stop()
  let calls = 0
  const b = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async () => {
      calls++
      return goodWeather()
    },
  })
  try {
    await b.start()
    await b.idle()
    const snap = await b.queries.snapshot(scope)
    expect(snap.task?.status).toBe('waiting_input')
    expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([
      { data: { code: 'INTERRUPTED', attempt: 1 } },
    ])
    expect(calls).toBe(0)
    await b.commands.submit(scope, 'b', '/retry')
    await b.idle()
    expect(calls).toBe(1)
    const end = await b.queries.snapshot(scope)
    expect(end.task).toMatchObject({ taskId: snap.task?.taskId, status: 'completed' })
    expect(end.events.filter((e) => e.type === 'tool.result')).toHaveLength(2)
  } finally {
    await b.stop()
  }
})
test('执行期间停止任务，不接受迟到的业务结果或继续派发', async () => {
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const r = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async () => {
      start.resolve()
      await resume.promise
      return goodWeather()
    },
  })
  try {
    await r.start()
    const s = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(s, 'first', '上海天气')
    await start.promise
    await r.commands.submit(s, 'stop', '/stop')
    resume.resolve()
    await r.idle()
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.status).toBe('cancelled')
    expect(snap.messages).toHaveLength(1)
    expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([{ data: { status: 'cancelled' } }])
  } finally {
    resume.resolve()
    await r.stop()
  }
})

test('多步工具调用没有早期历史时不写自动压缩事件，手动压缩仍只反馈一次', async () => {
  const r = await createRuntime(db, demoProvider, root, plugins, {
    context: { triggerRatio: 0.001, keepRecentTurns: 1, maxSummaryTokens: 500 },
  })
  try {
    const s = await chat(r, '上海现在几点？')
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.status).toBe('completed')
    expect(snap.events.filter((e) => e.type.startsWith('compact.'))).toEqual([])
    expect((await r.log.search(s)).map((x) => x.purpose)).toEqual(['intent', 'decision', 'decision'])
    await r.commands.submit(s, 'manual', '/compact')
    await r.idle()
    const manual = await r.queries.snapshot(s)
    expect(manual.events.filter((e) => e.type.startsWith('compact.'))).toMatchObject([
      { type: 'compact.started' },
      { type: 'compact.completed', data: { status: 'skipped', reason: 'NOTHING_TO_COMPACT', manual: true } },
    ])
    await r.commands.submit(s, 'next', '伦敦现在几点？')
    await r.idle()
    const after = await r.queries.snapshot(s)
    expect(after.events.slice(manual.events.length).filter((e) => e.type.startsWith('compact.'))).toMatchObject([
      { type: 'compact.started' },
      { type: 'compact.completed', data: { status: 'completed', through: 2 } },
    ])
    expect((await r.log.search(s)).filter((x) => x.purpose === 'compact')).toHaveLength(1)
  } finally {
    await r.stop()
  }
})

test('模型拒绝首轮过长输入时不生成空压缩事件，保留超长提示和重试入口', async () => {
  const r = await createRuntime(
    db,
    {
      ...demoProvider,
      async request() {
        throw Object.assign(Error('context limit'), { code: 'context_length_exceeded' })
      },
    },
    root,
    plugins,
  )
  try {
    const s = await chat(r, '普通问答')
    const snap = await r.queries.snapshot(s)
    expect(snap.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
    expect(snap.events.some((e) => e.data.reason === 'CONTEXT_TOO_LONG')).toBe(true)
    expect(snap.events.filter((e) => e.type.startsWith('compact.'))).toEqual([])
    expect((await r.log.search(s)).some((x) => x.purpose === 'compact')).toBe(false)
  } finally {
    await r.stop()
  }
})

test('自动压缩失败保留一次失败记录，同一轮工具决策不重复请求，手动压缩仍可重试', async () => {
  let available = false
  const compactProvider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (!available) throw Error('UNAVAILABLE')
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, demoProvider, root, plugins, {
    compactProvider,
    context: { triggerRatio: 0.001, keepRecentTurns: 1, maxSummaryTokens: 500 },
  })
  try {
    const scope = await chat(r, '你好')
    await r.commands.submit(scope, 'clock', '上海现在几点？')
    await r.idle()
    const snap = await r.queries.snapshot(scope)
    expect(snap.task?.status).toBe('completed')
    expect(snap.events.filter((e) => e.type === 'compact.failed')).toMatchObject([{ data: { reason: 'UNAVAILABLE' } }])
    available = true
    await r.commands.submit(scope, 'manual', '/compact')
    await r.idle()
    expect((await r.queries.snapshot(scope)).events.at(-1)).toMatchObject({
      type: 'compact.completed',
      data: { status: 'completed', manual: true },
    })
    expect((await r.log.search(scope)).filter((x) => x.purpose === 'compact').map((x) => x.status)).toEqual([
      'failed',
      'succeeded',
    ])
  } finally {
    await r.stop()
  }
})

test('独立 Compact 入口失败时保留原文、任务和工具回执，重试压缩不重做读取', async () => {
  let fail = true
  const compact: Provider = {
    profileId: 'anthropic',
    destination: 'summary.example.org',
    model: 'summary',
    maxOutputTokens: 900,
    contextWindow: 4000,
    async request(purpose, messages, max, _signal, tools) {
      if (purpose !== 'compact' || tools?.length || messages.some((m) => m.role === 'tool') || max > 900)
        throw Error('INVALID_RESPONSE')
      if (fail) throw Error('UNAVAILABLE')
      return { kind: 'compact', outputTokens: 10, text: JSON.stringify({ goal: '查询时间' }) }
    },
  }
  const r = await createRuntime(db, demoProvider, root, plugins, {
    compactProvider: compact,
    context: { triggerRatio: 0.8, keepRecentTurns: 1, maxSummaryTokens: 500 },
  })
  try {
    const s = await chat(r, '上海几点')
    await r.commands.submit(s, 'next', '世界时钟')
    await r.idle()
    const before = await r.queries.snapshot(s)
    expect(before.task?.status).toBe('waiting_input')
    await r.commands.submit(s, 'c', '/compact')
    await r.idle()
    const paused = await r.queries.snapshot(s)
    expect(paused.messages).toEqual(before.messages)
    expect(paused.task).toEqual(before.task)
    expect(paused.events.at(-1)).toMatchObject({ type: 'compact.failed', data: { reason: 'UNAVAILABLE' } })
    fail = false
    await r.commands.submit(s, 'd', '/compact')
    await r.idle()
    const after = await r.queries.snapshot(s)
    expect(after.events.at(-1)).toMatchObject({ type: 'compact.completed', data: { through: 2 } })
    expect(after.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(1)
    expect((await r.log.search(s)).filter((x) => x.purpose === 'compact')).toMatchObject([
      { profileId: 'anthropic', status: 'failed' },
      { profileId: 'anthropic', status: 'succeeded' },
    ])
  } finally {
    await r.stop()
  }
})
test('同协议同名模型换网关后也暂停待办，避免自动发给新接收方', async () => {
  const a = await createRuntime(db, { ...demoProvider, recipient: 'one' }, root)
  await a.stop()
  const s = { ...owner, conversationId: await a.commands.create(owner) }
  await a.commands.submit(s, 'first', '不应自动转发')
  const b = await createRuntime(db, { ...demoProvider, recipient: 'two' }, root)
  try {
    await b.start()
    await b.idle()
    expect(await b.log.search(s)).toEqual([])
    expect((await b.queries.snapshot(s)).task?.status).toBe('waiting_input')
  } finally {
    await b.stop()
  }
})
test('模型实际窗口不足时额外压缩一次，重试决策不会丢失已配对的结果', async () => {
  let calls = 0
  const provider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (args[1].at(-1)?.role === 'tool' && ++calls === 1)
        throw Object.assign(Error('context limit'), { code: 'context_length_exceeded' })
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, provider, root, plugins)
  try {
    const s = await chat(r, '普通问答')
    await r.commands.submit(s, 'clock', '东京现在几点')
    await r.idle()
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.status).toBe('completed')
    expect(snap.events.filter((e) => e.type === 'tool.attempt')).toHaveLength(1)
    expect(snap.events.filter((e) => e.type === 'compact.completed')).toHaveLength(1)
    expect(calls).toBe(2)
  } finally {
    await r.stop()
  }
})

test('工具成功后在时间线保留已校验的结果摘要，模型汇总失败也可核对', async () => {
  const provider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (args[1].at(-1)?.role === 'tool') throw Error('UNAVAILABLE')
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, provider, root, plugins, {
    bindings: bound,
    weatherTransport: async () => goodWeather(),
  })
  try {
    const s = await chat(r, '北京天气')
    const snap = await r.queries.snapshot(s)
    expect(snap.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
    expect(snap.events.find((e) => e.type === 'tool.result')?.data.summary).toContain('10 °C')
    expect(JSON.stringify(await r.audit.search(s))).not.toContain('北京')
  } finally {
    await r.stop()
  }
})
test('准备已入账但派发审计失败时终止而非循环派发', async () => {
  let count = 0
  const r = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async () => {
      count++
      return goodWeather()
    },
  })
  await db.exec(
    "CREATE RULE no_dispatch AS ON INSERT TO audit_events WHERE NEW.event='tool.dispatched' DO INSTEAD NOTHING",
  )
  try {
    const s = await chat(r, '深圳天气')
    expect(count).toBe(0)
    const snap = await r.queries.snapshot(s)
    expect(snap.task).toMatchObject({ status: 'waiting_input' })
    expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([{ data: { code: 'AUDIT_FAILED' } }])
    expect((await r.audit.search(s)).at(-1)?.event).toBe('tool.denied')
  } finally {
    await db.exec('DROP RULE no_dispatch ON audit_events')
    await r.stop()
  }
})
test('重启时取消已丧失绑定的重试，旧调用补记结果且不再触发网络', async () => {
  const start = Promise.withResolvers<void>()
  const a = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async (_, init) => {
      start.resolve()
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(Error())))
    },
  })
  await a.start()
  const s = { ...owner, conversationId: await a.commands.create(owner) }
  await a.commands.submit(s, 'first', '上海天气')
  await start.promise
  await a.stop()
  let calls = 0
  const b = await createRuntime(db, demoProvider, root, plugins, {
    bindings: [],
    weatherTransport: async () => {
      calls++
      return goodWeather()
    },
  })
  try {
    await b.start()
    await b.idle()
    expect(calls).toBe(0)
    const snap = await b.queries.snapshot(s)
    expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([{ data: { code: 'PERMISSION_DENIED' } }])
    expect(snap.task?.status).toBe('waiting_input')
  } finally {
    await b.stop()
  }
})
test('并发补充改口不使用上一次的城市结果，不重复派发旧参数', async () => {
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const latitudes: string[] = []
  const r = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async (url) => {
      latitudes.push(new URL(String(url)).searchParams.get('latitude')!)
      if (latitudes.length === 1) {
        start.resolve()
        await resume.promise
      }
      return goodWeather()
    },
  })
  try {
    await r.start()
    const s = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(s, 'm1', '北京天气')
    await start.promise
    await r.commands.submit(s, 'm2', '改为上海')
    resume.resolve()
    await r.idle()
    const snap = await r.queries.snapshot(s)
    expect(snap.messages.at(-1)?.content).toContain('上海')
    expect(snap.messages.filter((m) => m.role === 'assistant')).toHaveLength(1)
    expect(latitudes).toEqual(['39.9', '31.23'])
    expect((await r.log.search(s)).at(-1)?.resultRefs).toHaveLength(1)
  } finally {
    resume.resolve()
    await r.stop()
  }
})

test('连续暂时失败默认只派发四次，四个尝试归属同一调用', async () => {
  let count = 0
  const r = await createRuntime(db, demoProvider, root, plugins, {
    bindings: bound,
    weatherTransport: async () => {
      count++
      return new Response(null, { status: 503 })
    },
  })
  try {
    const s = await chat(r, '伦敦天气')
    const snap = await r.queries.snapshot(s)
    expect(count).toBe(4)
    expect(snap.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
    const events = snap.events.filter((e) => e.type === 'tool.retry')
    expect(events.map((e) => e.data.delayMs)).toEqual([1000, 2000, 4000])
    const audit = await r.audit.search(s)
    expect(audit.filter((a) => a.event === 'tool.dispatched').map((a) => a.attempt)).toEqual([1, 2, 3, 4])
    expect(new Set(audit.map((a) => a.callId)).size).toBe(1)
    expect(snap.events.filter((e) => e.type === 'tool.result')).toMatchObject([
      { data: { code: 'UNAVAILABLE', attempt: 4 } },
    ])
  } finally {
    await r.stop()
  }
}, 25000)
test('停止正在压缩的模型请求后不保存候选摘要，下一次仍压缩同一段原文', async () => {
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let aborted = false
  const provider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (args[0] === 'compact') {
        start.resolve()
        args[3].addEventListener('abort', () => {
          aborted = true
          resume.resolve()
        })
        await resume.promise
      }
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, provider, root, plugins, {
    context: { triggerRatio: 0.8, keepRecentTurns: 1, maxSummaryTokens: 400 },
  })
  try {
    const s = await chat(r, '你好')
    await r.commands.submit(s, 'two', '第二次')
    await r.idle()
    await r.commands.submit(s, 'compact', '/compact')
    await start.promise
    await r.commands.submit(s, 'end', '/stop')
    resume.resolve()
    await r.idle()
    expect(aborted).toBe(true)
    expect((await r.log.search(s)).at(-1)?.status).toBe('cancelled')
    await r.commands.submit(s, 'c2', '/compact')
    await r.idle()
    expect((await r.queries.snapshot(s)).events.at(-1)?.data.status).toBe('completed')
  } finally {
    resume.resolve()
    await r.stop()
  }
})

test('删除整段对话清理摘要、消息、模型记录、任务与回执，保留脱敏审计且不影响其他对话', async () => {
  const r = await createRuntime(db, demoProvider, root, plugins, {
    context: { triggerRatio: 0.8, keepRecentTurns: 1, maxSummaryTokens: 500 },
  })
  try {
    const s = await chat(r, '伦敦现在几点')
    const id = s.conversationId
    const other = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(other, 'a', '帮我润色邮件')
    await r.commands.submit(s, 'm2', '帮我润色邮件')
    await r.idle()
    await r.commands.submit(s, 'c', '/compact')
    await r.idle()
    const snap = await r.queries.snapshot(s)
    expect(snap.events.at(-1)?.data.status).toBe('completed')
    const audit = await r.audit.search(s)
    const callId = audit[0]!.callId
    const before = await r.queries.snapshot(other)
    await r.commands.remove(s)
    await expect(r.queries.snapshot(s)).rejects.toThrow('NOT_FOUND')
    await expect(r.queries.toolCall(s, callId)).rejects.toThrow('NOT_FOUND')
    expect((await r.queries.list(owner)).some((c) => c.conversationId === id)).toBe(false)
    expect(await r.queries.snapshot(other)).toEqual(before)
    expect(await r.log.search(s)).toEqual([])
    for (const table of [
      'conversations',
      'conversation_events',
      'conversation_messages',
      'tasks',
      'task_reads',
      'context_summaries',
      'agent_submissions',
      'agent_queue',
    ]) {
      expect((await db.sql().query('SELECT 1 FROM ' + table + ' WHERE conversation_id=$1', [id])).rows, table).toEqual(
        [],
      )
    }
    expect((await db.sql().query('SELECT 1 FROM task_read_attempts WHERE call_id=$1', [callId])).rows).toEqual([])
    expect(
      (await db.sql().query('SELECT event FROM audit_events WHERE conversation_id=$1 ORDER BY seq', [id])).rows.map(
        (x) => x.event,
      ),
    ).toEqual(audit.map((x) => x.event))
    const removed = await db.sql().query('SELECT * FROM audit_deletions WHERE conversation_id=$1', [id])
    expect(removed.rows).toHaveLength(1)
    expect(JSON.stringify(removed.rows)).not.toContain('伦敦')
    await expect(db.sql().query('DELETE FROM audit_deletions WHERE conversation_id=$1', [id])).rejects.toThrow(
      'APPEND_ONLY',
    )
  } finally {
    await r.stop()
  }
})

test('清理中途失败时事务回滚，原会话可继续使用', async () => {
  const r = await createRuntime(db, demoProvider, root)
  try {
    const s = await chat(r, '东京现在几点')
    const before = await r.queries.snapshot(s)
    const callId = (await r.audit.search(s))[0]!.callId
    await db.exec('CREATE RULE keep_chat AS ON DELETE TO conversations DO INSTEAD NOTHING')
    try {
      await expect(r.commands.remove(s)).rejects.toThrow('DELETE_FAILED')
    } finally {
      await db.exec('DROP RULE keep_chat ON conversations')
    }
    expect(await r.queries.snapshot(s)).toEqual(before)
    expect((await r.queries.toolCall(s, callId)).result).toMatchObject({ city: '东京' })
    await r.commands.submit(s, 'again', '帮我润色邮件')
    await r.idle()
    expect((await r.queries.snapshot(s)).task?.status).toBe('waiting_input')
  } finally {
    await r.stop()
  }
})

test('删除在途天气查询中止请求，只记一次取消，重启也不会重发', async () => {
  const started = Promise.withResolvers<void>()
  let calls = 0
  let aborted = false
  const options = {
    bindings: bound,
    weatherTransport: async (_: unknown, init?: RequestInit) => {
      calls++
      started.resolve()
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener('abort', () => {
          aborted = true
          reject(Error())
        }),
      )
    },
  }
  const r = await createRuntime(db, demoProvider, root, plugins, options)
  await r.start()
  const s = { ...owner, conversationId: await r.commands.create(owner) }
  try {
    await r.commands.submit(s, 'a', '上海天气')
    await started.promise
    const callId = (await r.audit.search(s))[0]!.callId
    expect(await r.queries.toolCall(s, callId)).toMatchObject({
      status: 'running',
      result: null,
      attempts: [{ durationMs: null }],
    })
    await r.commands.remove(s)
    await r.idle()
    expect(aborted).toBe(true)
    expect(
      (
        await db.sql().query('SELECT event FROM audit_events WHERE conversation_id=$1 ORDER BY seq', [s.conversationId])
      ).rows.map((x) => x.event),
    ).toEqual(['tool.allowed', 'tool.dispatched', 'tool.cancelled'])
  } finally {
    await r.stop()
  }
  const next = await createRuntime(db, demoProvider, root, plugins, options)
  try {
    await next.start()
    await next.idle()
    expect(calls).toBe(1)
    await expect(next.queries.snapshot(s)).rejects.toThrow('NOT_FOUND')
  } finally {
    await next.stop()
  }
})

test('压缩尚未退出时拒绝同会话的新提交，删除后没有迟到的摘要或请求记录', async () => {
  const start = Promise.withResolvers<void>()
  const abort = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const provider: Provider = {
    ...demoProvider,
    async request(...args) {
      if (args[0] === 'compact') {
        start.resolve()
        args[3].addEventListener('abort', () => abort.resolve())
        await release.promise
        return { kind: 'compact', text: '{"goal":"延迟结果"}', outputTokens: 8 }
      }
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(db, provider, root, plugins, {
    context: { triggerRatio: 0.8, keepRecentTurns: 1, maxSummaryTokens: 400 },
  })
  try {
    const s = await chat(r, '你好')
    await r.commands.submit(s, 'two', '第二次')
    await r.idle()
    await r.commands.submit(s, 'compact', '/compact')
    await start.promise
    const deletion = r.commands.remove(s)
    await abort.promise
    await expect(r.commands.submit(s, 'late', '迟到的消息')).rejects.toThrow('DELETING')
    release.resolve()
    await deletion
    await r.idle()
    expect(await r.log.search(s)).toEqual([])
    expect(
      (await db.sql().query('SELECT 1 FROM context_summaries WHERE conversation_id=$1', [s.conversationId])).rows,
    ).toEqual([])
  } finally {
    release.resolve()
    await r.stop()
  }
})

test('删除审计无法落库时保留会话和读取结果，恢复后可以重新确认删除', async () => {
  const r = await createRuntime(db, demoProvider, root)
  try {
    const s = await chat(r, '上海几点')
    const before = await r.queries.snapshot(s)
    const audit = await r.audit.search(s)
    await db.exec('CREATE RULE block_deletion AS ON INSERT TO audit_deletions DO INSTEAD NOTHING')
    try {
      await expect(r.commands.remove(s)).rejects.toThrow('AUDIT_FAILED')
    } finally {
      await db.exec('DROP RULE block_deletion ON audit_deletions')
    }
    expect(await r.queries.snapshot(s)).toEqual(before)
    expect(await r.audit.search(s)).toEqual(audit)
    expect((await r.queries.toolCall(s, audit[0]!.callId)).params).toEqual({ city: '上海' })
    await r.commands.remove(s)
    await expect(r.queries.snapshot(s)).rejects.toThrow('NOT_FOUND')
  } finally {
    await r.stop()
  }
})
