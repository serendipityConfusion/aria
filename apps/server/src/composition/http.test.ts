import { afterAll, expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { createRuntime } from '@aria/assistant-core'
import { createHttpApp } from './http.js'

const db = await testDatabase()
const runtime = await createRuntime(db, demoProvider, '../../plugins')
const origin = 'http://localhost:3210'
const { app } = await createHttpApp({ db, runtime, origin, authMode: 'passkey' })
const local = await createHttpApp({ db, runtime, origin })
await local.app.init()
await app.init()
afterAll(async () => {
  await local.app.close()
  await runtime.stop()
  await app.close()
  await db.close()
})
test('未登录不可读取或发送对话', async () => {
  expect((await app.inject({ url: '/api/models' })).statusCode).toBe(401)
  for (const url of ['/api/models', '/api/models/probe', '/api/models/test'])
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401)
  expect((await app.inject({ url: '/api/plugins' })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/api/plugins', payload: {} })).statusCode).toBe(401)
  expect((await app.inject({ url: '/api/conversations' })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/api/conversations', payload: {} })).statusCode).toBe(401)
})
test('会话目录选择只接受当前用户发起的选择请求，不能提供本机路径', async () => {
  const url = '/api/devices/choose-directory'
  const revision = 1
  expect((await app.inject({ method: 'POST', url, payload: { revision } })).statusCode).toBe(401)
  const { csrf } = (await local.app.inject({ url: '/api/session' })).json()
  const headers = { origin, 'x-csrf-token': csrf }
  expect((await local.app.inject({ method: 'POST', url, headers: { origin }, payload: { revision } })).statusCode).toBe(
    403,
  )
  expect(
    (await local.app.inject({ method: 'POST', url, headers, payload: { revision, path: '/tmp/example' } })).statusCode,
  ).toBe(400)
  expect((await local.app.inject({ method: 'POST', url, headers, payload: { revision } })).json()).toMatchObject({
    code: 'DEVICE_OFFLINE',
  })
})
test('绑定前校验请求来源和会话，拒绝错误绑定码', async () => {
  const r = await app.inject({ url: '/api/session' })
  expect(r.json()).toMatchObject({ authMode: 'passkey', registered: false, authenticated: false, profile: 'unconfigured' })
  expect(r.headers['set-cookie']).toContain('HttpOnly')
  const cookie = String(r.headers['set-cookie']).split(';')[0]!
  const post = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/auth/options', headers, payload: { code: 'incorrect' } })
  const csrf = { 'x-csrf-token': r.json().csrf }
  expect((await post({ origin, cookie })).statusCode).toBe(403)
  expect((await post({ ...csrf, cookie, origin: 'http://other.invalid' })).statusCode).toBe(403)
  expect((await post({ ...csrf, origin, cookie })).statusCode).toBe(401)
})

test('Nest 仅暴露受限令牌，HTTP 层无法取得业务实现或其他用途的方法', async () => {
  const { AGENT_COMMANDS, AGENT_QUERIES } = await import('@aria/assistant-core/contracts/agent')
  const { MODEL_PORT, MODEL_SETTINGS } = await import('@aria/assistant-core/contracts/models')
  expect(Object.keys(app.get(MODEL_SETTINGS)).sort()).toEqual(['change', 'list', 'probe', 'select'])
  const { TASK_MANAGER } = await import('@aria/assistant-core/contracts/tasks')
  const { HISTORY_READER } = await import('@aria/assistant-core/contracts/conversations')
  expect(Object.keys(app.get(AGENT_COMMANDS)).sort()).toEqual([
    'create',
    'decide',
    'leave',
    'organize',
    'remove',
    'submit',
  ])
  const { PLUGIN_MANAGEMENT } = await import('@aria/assistant-core/contracts/access')
  expect(Object.keys(app.get(PLUGIN_MANAGEMENT)).sort()).toEqual(['change', 'list'])
  const { DEVICES } = await import('@aria/assistant-core/contracts/devices')
  expect(Object.keys(app.get(DEVICES)).sort()).toEqual([
    'browse',
    'change',
    'chooseDirectory',
    'issue',
    'selectDirectory',
    'status',
  ])
  expect(Object.keys(app.get(AGENT_QUERIES)).sort()).toEqual([
    'events',
    'list',
    'snapshot',
    'subscribe',
    'subscribePreview',
    'toolCall',
  ])
  for (const token of [TASK_MANAGER, HISTORY_READER, MODEL_PORT]) expect(() => app.get(token)).toThrow()
})

test('默认无需绑定或登录，直接进入同一个本机工作区', async () => {
  expect(local.setupCode).toBeNull()
  const res = await local.app.inject({ url: '/api/session' })
  expect(res.json()).toMatchObject({ authenticated: true, authMode: 'local' })
  expect(res.headers['set-cookie']).toBeUndefined()
  expect(res.json().csrf).toBeTruthy()
  expect((await local.app.inject({ url: '/api/conversations' })).statusCode).toBe(200)
  const headers = { origin, 'x-csrf-token': res.json().csrf }
  const created = await local.app.inject({ method: 'POST', url: '/api/conversations', headers, payload: {} })
  expect(created.statusCode).toBe(201)
  const id = created.json().conversationId
  const history = '/api/conversations/' + id + '/history'
  const edit = (url: string, payload: object) => local.app.inject({ method: 'POST', url, headers, payload })
  expect((await edit(history + '?assistant=life', { archived: true })).statusCode).toBe(404)
  expect((await edit(history, { archived: true })).statusCode).toBe(204)
  expect((await edit(history, { title: '  我的归档  ' })).statusCode).toBe(204)
  const list = await local.app.inject({ url: '/api/conversations' })
  expect(list.json()).toContainEqual(expect.objectContaining({ conversationId: id, title: '我的归档', archived: true }))
  for (const endpoint of ['auth/options', 'auth/verify', 'logout']) {
    expect((await local.app.inject({ method: 'POST', url: '/api/' + endpoint, headers, payload: {} })).statusCode).toBe(
      404,
    )
  }
})

test('免登录仍保留写请求的来源与 CSRF 校验', async () => {
  const res = await local.app.inject({ url: '/api/session' })
  const post = (headers: Record<string, string>) =>
    local.app.inject({ method: 'POST', url: '/api/conversations', headers, payload: {} })
  expect((await post({ origin })).statusCode).toBe(403)
  expect((await post({ origin, 'x-csrf-token': 'incorrect' })).statusCode).toBe(403)
  expect((await post({ origin: 'https://other.invalid', 'x-csrf-token': res.json().csrf })).statusCode).toBe(403)
})

test('免登录只接受 localhost，跨站请求不能读取个人对话', async () => {
  const url = '/api/conversations'
  expect((await local.app.inject({ url, headers: { host: 'other.invalid:3210' } })).statusCode).toBe(403)
  expect((await local.app.inject({ url, headers: { 'sec-fetch-site': 'cross-site' } })).statusCode).toBe(403)
})

test('审计查询需要会话且只读，常规入口拿不到写审计的令牌', async () => {
  const { AUDIT_WRITER } = await import('@aria/assistant-core/contracts/audit')
  expect(() => app.get(AUDIT_WRITER)).toThrow()
  const id = await runtime.commands.create({ userId: 'owner', assistantId: 'main' })
  const url = '/api/conversations/' + id + '/audit'
  expect((await app.inject({ url })).statusCode).toBe(401)
  expect((await local.app.inject({ url })).json()).toEqual([])
  expect((await local.app.inject({ url, method: 'POST', payload: {} })).statusCode).toBe(404)
  const info = (await local.app.inject({ url: '/api/session' })).json()
  expect(info.settings).toMatchObject({
    plugins: ['writing', 'clock'],
    destination: 'local',
    compact: { profile: 'demo', proxied: false, triggerRatio: 0.8 },
    tools: [{ id: 'clock.now', bound: true, maxRetries: 3 }],
  })
})

test('工具策略或压缩预算改变时旧网页必须重新取得设置', async () => {
  const original = runtime.settings.configurationId
  for (const options of [
    { toolPolicy: { defaults: { maxRetries: 0 } } },
    { context: { triggerRatio: 0.6, keepRecentTurns: 2, maxSummaryTokens: 600 } },
  ]) {
    const next = await createRuntime(db, demoProvider, '../../plugins', undefined, options)
    try {
      expect(next.settings.configurationId).not.toBe(original)
    } finally {
      await next.stop()
    }
  }
})

test('测试连接只发送固定短消息，拒绝额外内容，不携带历史和工具', async () => {
  const requests: unknown[] = []
  const probe = await createRuntime(
    db,
    {
      ...demoProvider,
      async request(...args) {
        requests.push({ messages: args[1], tools: args[4] ?? [] })
        return demoProvider.request(...args)
      },
    },
    '../../plugins',
  )
  const { app: server } = await createHttpApp({ db, runtime: probe, origin })
  await server.init()
  try {
    const url = '/api/models/test'
    const session = await server.inject({ url: '/api/session' })
    const headers = { origin, 'x-csrf-token': session.json().csrf }
    const call = (payload: object) => server.inject({ url, method: 'POST', headers, payload })
    expect((await server.inject({ url, method: 'POST', payload: {} })).statusCode).toBe(403)
    expect((await call({ target: 'main', text: '注入' })).statusCode).toBe(400)
    expect(requests).toHaveLength(0)
    expect((await call({ target: 'main' })).json()).toMatchObject({ ok: true })
    expect(requests).toMatchObject([
      { messages: [{ role: 'user', content: expect.stringContaining('JSON') }], tools: [] },
    ])
  } finally {
    await server.close()
    await probe.stop()
  }
})

test('工具明细只读且归属当前会话，包含参数、返回值和逐次耗时，不暴露派发凭据', async () => {
  const owner = { userId: 'owner', assistantId: 'main' }
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  const other = await runtime.commands.create(owner)
  await runtime.commands.submit(scope, 'read', '伦敦现在几点？')
  await runtime.idle()
  const before = await runtime.audit.search(scope)
  const callId = before[0]!.callId
  const path = (id: string) => '/api/conversations/' + id + '/tools/' + callId
  const url = path(scope.conversationId)
  const res = await local.app.inject({ url })
  expect(res.statusCode).toBe(200)
  expect(res.json()).toMatchObject({
    callId,
    toolId: 'clock.now',
    version: '1.0.0',
    target: 'server',
    status: 'succeeded',
    params: { city: '伦敦' },
    result: { city: '伦敦', zone: 'Europe/London', time: expect.any(String) },
    attempts: [{ attempt: 1, code: 'OK', startedAt: expect.any(String), durationMs: expect.any(Number) }],
    policy: { maxRetries: 3 },
  })
  expect(res.body).not.toMatch(/recipient|providerCallId|userId|伦敦现在几点/)
  expect((await app.inject({ url })).statusCode).toBe(401)
  expect((await local.app.inject({ url: path(other) })).statusCode).toBe(404)
  await expect(runtime.queries.toolCall({ ...scope, userId: 'other' }, callId)).rejects.toThrow('NOT_FOUND')
  expect(await runtime.audit.search(scope)).toEqual(before)
})

test('删除需登录模式对应的身份、同源和 CSRF，删除后原链接和消息接口都不可用', async () => {
  const owner = { userId: 'owner', assistantId: 'main' }
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  const url = '/api/conversations/' + scope.conversationId
  const csrf = (await local.app.inject({ url: '/api/session' })).json().csrf
  const headers = { origin, 'x-csrf-token': csrf }
  const remove = (h: Record<string, string>) => local.app.inject({ method: 'DELETE', url, headers: h })
  expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(401)
  expect((await remove({ origin })).statusCode).toBe(403)
  expect((await remove({ ...headers, origin: 'https://other.invalid' })).statusCode).toBe(403)
  await expect(runtime.commands.remove({ ...scope, assistantId: 'other' })).rejects.toThrow('NOT_FOUND')
  expect((await local.app.inject({ url })).statusCode).toBe(200)
  expect((await remove(headers)).statusCode).toBe(204)
  expect((await remove(headers)).statusCode).toBe(404)
  expect((await local.app.inject({ url })).statusCode).toBe(404)
  expect((await local.app.inject({ url: url + '/events' })).statusCode).toBe(404)
  expect(
    (
      await local.app.inject({
        url: url + '/messages',
        method: 'POST',
        headers,
        payload: { clientMessageId: 'next', text: '晚到的输入' },
      })
    ).statusCode,
  ).toBe(404)
})

test('设备管理校验登录、来源、CSRF 和字段类型，读写均按已注册助手隔离', async () => {
  expect((await app.inject({ url: '/api/devices' })).statusCode).toBe(401)
  const client = local.app
  const headers = {
    host: 'localhost',
    origin,
    'x-csrf-token': (await client.inject({ url: '/api/session', headers: { host: 'localhost' } })).json().csrf,
  }
  const revision = (await client.inject({ url: '/api/devices', headers })).json().revision
  const action = { kind: 'permissions', enabled: true, revision }
  for (const h of [
    { ...headers, origin: 'http://other.invalid' },
    { ...headers, 'x-csrf-token': '' },
  ]) {
    expect(
      (await client.inject({ method: 'POST', url: '/api/devices/change', headers: h, payload: action })).statusCode,
    ).toBe(403)
  }
  for (const payload of [
    { ...action, enabled: 'false' },
    { ...action, userId: 'owner' },
    { kind: 'pair', revision },
  ]) {
    expect((await client.inject({ method: 'POST', url: '/api/devices/change', headers, payload })).statusCode).toBe(400)
  }
  expect((await client.inject({ url: '/api/conversations?assistant=unknown', headers })).statusCode).toBe(403)
  const id = (
    await client.inject({ method: 'POST', url: '/api/conversations?assistant=life', headers, payload: {} })
  ).json().conversationId
  expect((await client.inject({ url: '/api/conversations/' + id, headers })).statusCode).toBe(404)
  expect((await client.inject({ url: '/api/conversations/' + id + '?assistant=life', headers })).statusCode).toBe(200)
})
