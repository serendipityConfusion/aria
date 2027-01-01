import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterAll, expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner } from '@aria/assistant-core'
import { createHttpApp } from './http.js'

const requests: { effort?: string; model: string; key: string; stream?: boolean; messages: unknown }[] = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  const { model, stream, messages } = body
  requests.push({
    effort: body.reasoning_effort,
    model,
    key: String(req.headers.authorization ?? req.headers['x-api-key']),
    messages,
    stream,
  })
  if (model === 'bad') {
    res.writeHead(401)
    res.end('{}')
    return
  }
  const intent = body.tools?.[0]?.function?.name === 'aria_intent'
  const fn = intent
    ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
    : { name: 'aria_finish', arguments: JSON.stringify({ text: '来自' + model }) }
  res.setHeader('Content-Type', 'application/json')
  res.end(
    JSON.stringify(
      req.url?.endsWith('/messages')
        ? { content: [{ type: 'text', text: '{"ok":true}' }], stop_reason: 'end_turn' }
        : {
            choices: [
              body.tools
                ? {
                    message: { tool_calls: [{ id: 'c', type: 'function', function: fn }] },
                    finish_reason: 'tool_calls',
                  }
                : {
                    message: { content: model === 'solo' ? '{"goal":"回归测试摘要"}' : '{"ok":true}' },
                    finish_reason: 'stop',
                  },
            ],
          },
    ),
  )
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const location = upstream.address()
if (!location || typeof location === 'string') throw Error()
const origin = 'http://localhost:3210',
  host = 'http://127.0.0.1:' + location.port
const db = await testDatabase()
const key = randomBytes(32)
const boot = () =>
  createRuntime(db, demoProvider, '../../plugins', undefined, {
    modelConfig: { key, env: { ARIA_ALLOWED_PRIVATE_ORIGINS: host } },
  })
const runtime = await boot()
const { app } = await createHttpApp({ db, runtime, origin })
await app.init()
afterAll(async () => {
  await app.close()
  await runtime.stop()
  await db.close()
  upstream.closeAllConnections()
  upstream.close()
})
const get = async (path = 'models', assistant = 'main') =>
  (await app.inject({ url: '/api/' + path + '?assistant=' + assistant })).json()
const headers = { origin, 'x-csrf-token': (await get('session')).csrf }
const post = (payload: object, assistant = 'main', url = 'models') =>
  app.inject({ method: 'POST', url: '/api/' + url + '?assistant=' + assistant, headers, payload })
const profile = {
  name: '本地网关',
  format: 'openai',
  baseUrl: host + '/v1',
  model: 'one',
  apiKey: 'private-credential',
  contextWindow: 16000,
  maxOutputTokens: 1700,
  proxy: '',
}
const ask = async (assistantId: string) => {
  const scope = { ...owner, assistantId, conversationId: await runtime.commands.create({ ...owner, assistantId }) }
  await runtime.commands.submit(scope, randomUUID(), '你好')
  await runtime.idle()
  return (await runtime.queries.snapshot(scope)).messages.at(-1)?.content
}
test('仅可测试已发布的模型，发布需明确确认，拒绝未放行的地址和错误版本，密钥不回显', async () => {
  const panel = await get()
  expect(panel.effective.main).toBe('demo')
  const save = { kind: 'save', confirm: true, revision: panel.revision, profile }
  expect((await app.inject({ method: 'POST', url: '/api/models', payload: save })).statusCode).toBe(403)
  expect((await post({ ...save, profile: { ...profile, baseUrl: 'https://example.com/v1' } })).statusCode).toBe(400)
  expect((await post({ ...save, profile: { ...profile, proxy: 'http://127.0.0.1:1' } })).statusCode).toBe(400)
  expect((await post({ ...save, profile: { ...profile, maxOutputTokens: 16000 } })).statusCode).toBe(400)
  const before = requests.length
  expect((await post({ kind: 'save', revision: panel.revision, profile })).statusCode).toBe(400)
  expect((await post({ profile }, 'main', 'models/probe')).statusCode).toBe(400)
  expect(requests).toHaveLength(before)
  expect(await get()).toEqual(panel)
  const published = (await post(save)).json()
  const probe = { id: published.profiles.at(-1).id, revision: published.revision }
  expect(requests).toHaveLength(before)
  expect((await post({ ...probe, profile }, 'main', 'models/probe')).statusCode).toBe(400)
  expect((await post({ ...probe, revision: 0 }, 'main', 'models/probe')).statusCode).toBe(409)
  expect((await post(probe, 'main', 'models/probe')).json()).toEqual({ ok: true })
  expect(requests.at(-1)?.key).toBe('Bearer ' + profile.apiKey)
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('JSON')
  const broken = await post({
    ...save,
    revision: published.revision,
    profile: { ...profile, id: probe.id, model: 'bad' },
  })
  expect((await post({ ...probe, revision: broken.json().revision }, 'main', 'models/probe')).json()).toEqual({
    ok: false,
    code: 'AUTH_FAILED',
  })
  expect((await post({ kind: 'delete', id: probe.id, revision: broken.json().revision })).statusCode).toBe(400)
  const deletion = { kind: 'delete', confirm: true, id: probe.id, revision: broken.json().revision }
  expect((await post({ ...deletion, replacementId: 'demo' })).statusCode).toBe(400)
  const removed = await post(deletion)
  expect(removed.statusCode).toBe(200)
  const saved = await post({
    ...save,
    revision: removed.json().revision,
    profile: { ...profile, name: '备用入口', proxy: host, proxyAuth: 'user:test-proxy-password' },
  })
  expect(saved.statusCode).toBe(200)
  expect(saved.body).not.toContain(profile.apiKey)
  expect(saved.body).not.toContain('test-proxy-password')
  expect(saved.json().profiles.at(-1)).toMatchObject({ hasProxyAuth: true, hasApiKey: true, proxy: host })
  expect(saved.json().effective.main).toBe('demo')
  expect((await post(save)).statusCode).toBe(409)
  for (const table of ['model_settings', 'audit_security']) {
    const rows = JSON.stringify((await db.sql().query('SELECT * FROM ' + table)).rows)
    expect(rows).not.toContain(profile.apiKey)
    expect(rows).not.toContain('test-proxy-password')
  }
  await expect(
    createRuntime(db, demoProvider, '../../plugins', undefined, {
      modelConfig: { key: randomBytes(32), env: { ARIA_ALLOWED_PRIVATE_ORIGINS: host } },
    }),
  ).rejects.toThrow('MODEL_SETTINGS_UNAVAILABLE')
  const item = saved.json().profiles.at(-1)
  const update = { ...profile, id: item.id, name: item.name, apiKey: '', proxy: host }
  const changed = await post({ ...save, revision: saved.json().revision, profile: { ...update, proxyAuth: null } })
  expect(changed.json().profiles.at(-1).hasProxyAuth).toBe(false)
  expect(
    (await post({ kind: 'delete', confirm: true, revision: changed.json().revision, id: item.id })).statusCode,
  ).toBe(200)
})
test('服务端默认与助手独立覆盖热切换，重启恢复，拒绝复用凭据到新地址', async () => {
  const old = await get('session')
  const save = { kind: 'save', confirm: true, revision: (await get()).revision }
  for (const reasoningEffort of ['unknown', null, 1]) {
    expect((await post({ ...save, profile: { ...profile, reasoningEffort } })).statusCode).toBe(400)
  }
  for (const reasoning of [
    { provider: { levels: ['low'] } },
    { override: [] },
    { override: ['high', 'unsafe'] },
    { provider: { levels: ['high'], headers: { key: 'ignored' } } },
  ]) {
    expect((await post({ ...save, profile: { ...profile, reasoning, reasoningEffort: 'high' } })).statusCode).toBe(400)
  }
  const reasoning = { provider: { levels: ['low', 'medium'], defaultEffort: 'low' }, override: ['low', 'high'] }
  const initial = (await post({ ...save, profile: { ...profile, reasoning, reasoningEffort: 'high' } })).json()
  const item = initial.profiles.find((p: { name: string }) => p.name === profile.name)
  expect(item.reasoning).toEqual(reasoning)
  const change = { kind: 'default', revision: initial.revision, main: item.id, compact: null }
  expect((await post(change)).statusCode).toBe(400)
  const saved = (await post({ ...change, confirm: true })).json()
  expect((await get('session', 'life')).model).toBe('one')
  const conversationId = await runtime.commands.create(owner)
  const rejected = await app.inject({
    method: 'POST',
    url: '/api/conversations/' + conversationId + '/messages',
    headers: { ...headers, 'x-aria-model': old.modelRouteId },
    payload: { clientMessageId: randomUUID(), text: '未发送的消息' },
  })
  expect(rejected.json()).toEqual({ code: 'PROFILE_CHANGED' })
  expect((await runtime.queries.snapshot({ ...owner, conversationId })).messages).toHaveLength(0)
  expect(await ask('life')).toBe('来自one')
  expect(requests.at(-1)?.effort).toBe('high')
  expect((await get('session')).reasoningEffort).toBe('high')
  const scope = { ...owner, conversationId }
  expect((await runtime.queries.snapshot(scope)).conversationModel?.reasoningEffort).toBe('high')
  const submit = (reasoningEffort: string) =>
    post(
      { clientMessageId: 'override', text: '临时调整', reasoningEffort },
      'main',
      'conversations/' + conversationId + '/messages',
    )
  expect((await submit('unsupported')).statusCode).toBe(400)
  expect((await submit('medium')).statusCode).toBe(400)
  expect((await submit('max')).statusCode).toBe(400)
  expect((await submit('low')).statusCode).toBe(202)
  await runtime.idle()
  expect(requests.slice(-2).map((r) => r.effort)).toEqual(['low', 'low'])
  expect((await submit('high')).statusCode).toBe(409)
  expect((await runtime.queries.snapshot(scope)).conversationModel?.reasoningEffort).toBe('high')
  expect(
    (await post({ kind: 'assistant', revision: saved.revision, main: 'demo', compact: null, confirm: true }, 'life'))
      .statusCode,
  ).toBe(200)
  expect(await ask('life')).toContain('本地演示模式')
  expect(await ask('main')).toBe('来自one')
  expect(requests.at(-1)?.effort).toBe('high')
  const current = await get()
  const edit = {
    kind: 'save',
    confirm: true,
    revision: current.revision,
    profile: { ...profile, id: item.id, apiKey: '', model: 'two' },
  }
  expect((await post({ ...edit, profile: { ...edit.profile, baseUrl: host + '/elsewhere' } })).statusCode).toBe(400)
  const bad = await post({ ...edit, profile: { ...edit.profile, model: 'bad' } })
  expect(bad.json()).toEqual({ code: 'MODEL_TEST_FAILED' })
  expect((await get('session')).model).toBe('one')
  expect((await post(edit)).statusCode).toBe(200)
  expect(await ask('main')).toBe('来自two')
  expect(requests.at(-1)?.key).toBe('Bearer ' + profile.apiKey)
  const next = await boot()
  try {
    expect((await next.modelSettings.list(owner)).effective.main).toBe(item.id)
    expect((await next.modelSettings.list({ ...owner, assistantId: 'life' })).effective.main).toBe('demo')
    expect((await next.settingsFor('main')).contextWindow).toBe(16000)
    expect((await next.settingsFor('life')).destination).toBe('local')
  } finally {
    await next.stop()
  }
  const after = await get()
  expect((await post({ kind: 'delete', confirm: true, id: item.id, revision: after.revision })).statusCode).toBe(409)
  expect(
    (await post({ kind: 'default', revision: after.revision, main: null, compact: null, confirm: true })).statusCode,
  ).toBe(200)
  expect(
    (await post({ kind: 'delete', confirm: true, id: item.id, revision: (await get()).revision })).statusCode,
  ).toBe(200)
  expect((await get('session')).profile).toBe('demo')
  expect((await get()).history.some((h: { event: string }) => h.event === 'model.default')).toBe(true)
})

test('并发写入仅一次生效，变更审计失败回滚授权，冷启动保留新接收方和系统日历', async () => {
  const temp = await testDatabase()
  const start = () =>
    createRuntime(temp, demoProvider, '../../plugins', undefined, {
      modelConfig: { key, env: { ARIA_ALLOWED_PRIVATE_ORIGINS: host } },
    })
  const r = await start()
  const settings = r.modelSettings
  const read = async () =>
    (await temp.sql().query('SELECT revision,digest,bound,calendar_bound,device_id FROM access_policies')).rows[0]
  try {
    await temp
      .sql()
      .query("UPDATE access_policies SET device_id='mac',bound=true,calendar_bound=true,calendar=$1", [
        JSON.stringify({ id: 'system-default', alias: '系统默认日历' }),
      ])
    const before = await read()
    const results = await Promise.allSettled(
      [1, 2].map((n) =>
        settings.change(owner, {
          kind: 'save',
          confirm: true,
          revision: 0,
          profile: { ...profile, name: 'test' + n, format: 'openai' },
        }),
      ),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const saved = await settings.list(owner)
    expect(saved.revision).toBe(1)
    expect(await read()).toEqual(before)
    const action = {
      kind: 'default' as const,
      main: saved.profiles.at(-1)!.id,
      compact: null,
      revision: 1,
      confirm: true as const,
    }
    await temp.exec("ALTER TABLE audit_security ADD CONSTRAINT test_fail CHECK (event <> 'settings.changed') NOT VALID")
    await expect(settings.change(owner, action)).rejects.toThrow('AUDIT_FAILED')
    expect(await settings.list(owner)).toEqual(saved)
    expect(await read()).toEqual(before)
    await temp.exec('ALTER TABLE audit_security DROP CONSTRAINT test_fail')
    await settings.change(owner, action)
    const updated = await read()
    expect(updated).toMatchObject({ bound: false, calendar_bound: true, device_id: 'mac' })
    expect(updated).not.toEqual(before)
    const restarted = await start()
    try {
      expect(await read()).toEqual(updated)
      expect(restarted.modelFor('life')).toMatchObject({ profile: 'openai', model: 'one' })
    } finally {
      await restarted.stop()
    }
  } finally {
    await r.stop()
    await temp.close()
  }
})

test('在途任务使用固定模型，完成后才可切换', async () => {
  const temp = await testDatabase()
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  const running = {
    ...demoProvider,
    request: async (...args: Parameters<typeof demoProvider.request>) => {
      started.resolve()
      await finish.promise
      return demoProvider.request(...args)
    },
  }
  const r = await createRuntime(temp, running, '../../plugins', undefined, {
    modelConfig: { key, env: { ARIA_ALLOWED_PRIVATE_ORIGINS: host } },
  })
  try {
    const saved = await r.modelSettings.change(owner, {
      kind: 'save',
      confirm: true,
      revision: 0,
      profile: { ...profile, format: 'openai' },
    })
    const action = {
      kind: 'default' as const,
      main: saved.profiles.at(-1)!.id,
      compact: null,
      revision: 1,
      confirm: true as const,
    }
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, randomUUID(), '你好')
    await started.promise
    await expect(r.modelSettings.change(owner, action)).rejects.toThrow('MODEL_BUSY')
    finish.resolve()
    await r.idle()
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toContain('本地演示模式')
    expect((await r.modelSettings.change(owner, action)).revision).toBe(2)
  } finally {
    finish.resolve()
    await r.stop()
    await temp.close()
  }
})

test('删除已引用模型时一次替换默认及两位助手的引用，共享版本且审计失败整笔回滚', async () => {
  const temp = await testDatabase()
  const start = () =>
    createRuntime(temp, demoProvider, '../../plugins', undefined, {
      modelConfig: { key, env: { ARIA_ALLOWED_PRIVATE_ORIGINS: host } },
    })
  const r = await start()
  const settings = r.modelSettings
  const life = { ...owner, assistantId: 'life' }
  try {
    const saved = await settings.change(owner, {
      kind: 'save',
      confirm: true,
      profile: { ...profile, format: 'openai' },
      revision: 0,
    })
    const id = saved.profiles.at(-1)!.id
    await settings.change(owner, { kind: 'default', main: id, compact: null, revision: 1, confirm: true })
    await settings.change(owner, { kind: 'assistant', main: 'demo', compact: id, revision: 2, confirm: true })
    const before = await settings.change(life, {
      kind: 'assistant',
      main: id,
      compact: 'follow',
      revision: 3,
      confirm: true,
    })
    expect(before.profiles.at(-1)?.usage).toEqual([
      { scope: 'default', main: true, compact: true },
      { scope: 'main', main: false, compact: true },
      { scope: 'life', main: true, compact: true },
    ])
    const deletion = { kind: 'delete' as const, id, confirm: true as const, revision: 4, replacementId: 'demo' }
    for (const replacementId of [id, 'missing', 'follow', '']) {
      await expect(settings.change(owner, { ...deletion, replacementId })).rejects.toThrow('INVALID_MODEL_CONFIG')
    }
    await expect(settings.change(owner, { ...deletion, id: 'demo' })).rejects.toThrow('INVALID_MODEL_CONFIG')
    await expect(settings.change(owner, { ...deletion, revision: 3 })).rejects.toThrow('STALE_REVISION')
    await temp.exec(
      "ALTER TABLE audit_security ADD CONSTRAINT reject_delete CHECK (event <> 'model.deleted') NOT VALID",
    )
    await expect(settings.change(owner, deletion)).rejects.toThrow('AUDIT_FAILED')
    expect(await settings.list(life)).toEqual(before)
    await temp.exec('ALTER TABLE audit_security DROP CONSTRAINT reject_delete')
    const after = await settings.change(owner, deletion)
    expect(after.revision).toBe(5)
    expect(after.profiles.map((p) => p.id)).toEqual(['demo'])
    expect(after.defaults).toEqual({ main: 'demo', compact: null })
    expect(after.assistant).toEqual({ main: 'demo', compact: 'demo' })
    expect(after.history[0]).toMatchObject({ event: 'model.deleted', revision: 5 })
    expect(JSON.parse(after.history[0]!.reference!)).toEqual({
      id,
      replacementId: 'demo',
      usage: before.profiles.at(-1)!.usage,
    })
    const recovered = await start()
    try {
      const panel = await recovered.modelSettings.list(life)
      expect(panel.assistant).toEqual({ main: 'demo', compact: 'follow' })
      expect(panel.effective).toEqual({ main: 'demo', compact: 'demo' })
      expect(panel.profiles.map((p) => p.id)).toEqual(['demo'])
    } finally {
      await recovered.stop()
    }
  } finally {
    await r.stop()
    await temp.close()
  }
})

test('会话模型只影响本会话，保留选择、校验旧入口并随删除清理', async () => {
  const panel = (
    await post({
      kind: 'save',
      confirm: true,
      revision: (await get()).revision,
      profile: { ...profile, name: '会话专用', model: 'solo' },
    })
  ).json()
  const id = panel.profiles.at(-1).id
  const defaults = await get('session')
  const pick = { id, confirm: true, revision: panel.revision, modelRouteId: defaults.modelRouteId }
  const start = await post({ model: pick }, 'main', 'conversations')
  const scope = { ...owner, conversationId: start.json().conversationId }
  const url = 'conversations/' + scope.conversationId
  const selected = (await get(url)).conversationModel
  expect(selected).toMatchObject({ id, model: 'solo', profile: 'openai', deviceAllowed: false })
  expect(JSON.stringify(selected)).not.toContain(profile.apiKey)
  expect((await get('session')).modelRouteId).toBe(defaults.modelRouteId)
  expect((await get()).profiles.at(-1)).toMatchObject({ inUse: true, conversationCount: 1 })
  const change = { ...pick, id: null, modelRouteId: selected.modelRouteId }
  expect((await post(change, 'life', url + '/model')).statusCode).toBe(404)
  expect((await post({ ...change, confirm: false }, 'main', url + '/model')).statusCode).toBe(400)
  expect((await post({ ...change, id: 'draft' }, 'main', url + '/model')).statusCode).toBe(400)
  expect((await post(pick, 'main', url + '/model')).json().code).toBe('PROFILE_CHANGED')
  await expect(runtime.commands.submit(scope, randomUUID(), '旧窗口', defaults.modelRouteId)).rejects.toThrow(
    'PROFILE_CHANGED',
  )
  const startAt = requests.length
  await runtime.commands.submit(scope, randomUUID(), '使用指定模型', selected.modelRouteId)
  await runtime.idle()
  expect((await get(url)).messages.at(-1).content).toBe('来自solo')
  expect(requests.slice(startAt).map((r) => r.model)).toEqual(['solo', 'solo'])
  for (let i = 0; i < 3; i++) {
    await runtime.commands.submit(scope, randomUUID(), '历史消息' + i, selected.modelRouteId)
    await runtime.idle()
  }
  const count = requests.length
  await runtime.commands.submit(scope, randomUUID(), '/compact', selected.modelRouteId)
  await runtime.idle()
  expect(requests).toHaveLength(count + 1)
  expect(requests.at(-1)?.model).toBe('solo')
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('压缩成结构化摘要')
  const restarted = await boot()
  try {
    expect((await restarted.queries.snapshot(scope)).conversationModel).toEqual(selected)
  } finally {
    await restarted.stop()
  }
  expect((await post(change, 'main', url + '/model')).json()).toMatchObject({
    id: null,
    modelRouteId: defaults.modelRouteId,
  })
  expect(
    (
      await db
        .sql()
        .query('SELECT invalid_reason FROM context_summaries WHERE conversation_id=$1', [scope.conversationId])
    ).rows,
  ).toContainEqual({ invalid_reason: 'PROFILE_CHANGED' })
  expect((await get()).profiles.at(-1).conversationCount).toBe(0)
  expect((await post(pick, 'main', url + '/model')).json()).toEqual(selected)
  const changes = (await runtime.queries.snapshot(scope)).events.filter((e) => e.type === 'model.changed')
  expect(changes.map((e) => [e.data.fromModel, e.data.toModel])).toEqual([
    ['solo', defaults.model],
    [defaults.model, 'solo'],
  ])
  expect(JSON.stringify(changes)).not.toContain(profile.apiKey)
  const del = { kind: 'delete', id, revision: panel.revision, confirm: true }
  expect((await post(del)).json().code).toBe('MODEL_IN_USE')
  expect((await post({ ...del, replacementId: 'demo' })).statusCode).toBe(200)
  expect((await get(url)).conversationModel.id).toBe('demo')
  await runtime.commands.remove(scope)
  expect((await get()).profiles.find((x: { id: string }) => x.id === 'demo').conversationCount).toBe(0)
  expect(
    (await db.sql().query('SELECT * FROM model_conversation_routes WHERE conversation_id=$1', [scope.conversationId]))
      .rows,
  ).toHaveLength(0)
})

test('受保护历史、待补充任务和审计失败阻止切换，失败不留下路由或新会话', async () => {
  const panel = (
    await post({
      kind: 'save',
      confirm: true,
      revision: (await get()).revision,
      profile: { ...profile, name: '安全检查' },
    })
  ).json()
  const id = panel.profiles.at(-1).id
  const pick = {
    id,
    confirm: true as const,
    revision: panel.revision,
    modelRouteId: (await get('session')).modelRouteId,
  }
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  const url = 'conversations/' + scope.conversationId + '/model'
  const before = requests.length
  await runtime.commands.submit(scope, randomUUID(), '润色邮件')
  await runtime.idle()
  expect((await runtime.queries.snapshot(scope)).task?.status).toBe('waiting_input')
  expect((await post(pick, 'main', url)).json().code).toBe('MODEL_BUSY')
  await runtime.commands.submit(scope, randomUUID(), '/stop')
  await runtime.idle()
  await db
    .sql()
    .query('INSERT INTO access_sensitive SELECT $1,user_id,$2,generation FROM access_policies WHERE user_id=$3', [
      scope.conversationId,
      scope.assistantId,
      scope.userId,
    ])
  expect((await post(pick, 'main', url)).json().code).toBe('MODEL_PROTECTED')
  expect((await runtime.queries.snapshot(scope)).conversationModel?.id).toBeNull()
  expect(
    (await db.sql().query('SELECT * FROM model_conversation_routes WHERE conversation_id=$1', [scope.conversationId]))
      .rows,
  ).toEqual([])
  const current = await runtime.queries.list(owner)
  await db.exec(
    "ALTER TABLE audit_security ADD CONSTRAINT reject_selection CHECK(event <> 'model.conversation') NOT VALID",
  )
  try {
    await expect(runtime.modelSettings.select(owner, pick)).rejects.toThrow('AUDIT_FAILED')
    expect(await runtime.queries.list(owner)).toEqual(current)
    expect((await get()).profiles.at(-1).conversationCount).toBe(0)
    expect((await db.sql().query('SELECT * FROM model_conversation_routes WHERE entry_id=$1', [id])).rows).toEqual([])
  } finally {
    await db.exec('ALTER TABLE audit_security DROP CONSTRAINT reject_selection')
  }
  expect(requests.length).toBe(before)
  await runtime.commands.remove(scope)
  expect((await post({ kind: 'delete', id, revision: panel.revision, confirm: true })).statusCode).toBe(200)
})

test('本机会话只持久化随机标识与预算，重启可恢复，禁止借此配置默认模型或上传入口', async () => {
  const defaults = await get('session')
  const panel = await get()
  const local = { format: 'openai', contextWindow: 8192, maxOutputTokens: 2048 }
  const pick = {
    id: 'local:' + randomUUID(),
    local,
    confirm: true,
    revision: panel.revision,
    modelRouteId: defaults.modelRouteId,
  }
  for (const invalid of [
    { local: { ...local, baseUrl: host } },
    { local: { ...local, apiKey: profile.apiKey } },
    { local: { ...local, maxOutputTokens: 8192 } },
    { id: 'local:' + '-'.repeat(36) },
    { id: 'demo' },
    { local: null },
  ]) {
    expect((await post({ model: { ...pick, ...invalid } }, 'main', 'conversations')).statusCode).toBe(400)
  }
  const start = await post({ model: pick }, 'main', 'conversations')
  expect(start.statusCode).toBe(201)
  const scope = { ...owner, conversationId: start.json().conversationId }
  const selected = start.json().conversationModel
  expect(selected).toMatchObject({ id: pick.id, profile: 'openai', model: '本机模型', deviceAllowed: false })
  const saved = await db
    .sql()
    .query('SELECT entry_id,client_budget FROM model_conversation_routes WHERE conversation_id=$1', [
      scope.conversationId,
    ])
  expect(saved.rows).toEqual([{ entry_id: pick.id, client_budget: local }])
  expect(
    (await post({ kind: 'default', main: pick.id, compact: null, confirm: true, revision: panel.revision })).statusCode,
  ).toBe(400)
  expect((await get()).effective).toEqual(panel.effective)
  expect((await get()).revision).toBe(panel.revision)
  const restarted = await boot()
  try {
    expect((await restarted.queries.snapshot(scope)).conversationModel).toEqual(selected)
  } finally {
    await restarted.stop()
  }
  await runtime.commands.remove(scope)
  expect(
    (await db.sql().query('SELECT * FROM model_conversation_routes WHERE conversation_id=$1', [scope.conversationId]))
      .rows,
  ).toEqual([])
})

test('旧版本机模型请求按调用时间恢复绑定，切换后的配置不会覆盖历史', async () => {
  const scope = { ...owner, conversationId: randomUUID() }
  const first = 'local:' + randomUUID()
  const second = 'local:' + randomUUID()
  const sql = db.sql()
  for (const [index, id] of [first, second, null].entries()) {
    await sql.query(
      `INSERT INTO audit_security(user_id,assistant_id,revision,event,reference,time)
       VALUES($1,$2,1,'model.conversation',$3,$4)`,
      [
        scope.userId,
        scope.assistantId,
        JSON.stringify({ conversationId: scope.conversationId, id }),
        new Date(10000 + index * 10000).toISOString(),
      ],
    )
  }
  for (const [index, time] of [5000, 15000, 25000, 35000, 45000].entries()) {
    await sql.query(
      `INSERT INTO model_requests(id,user_id,assistant_id,conversation_id,profile_id,model,manifest,attempt,status,destination,started_at)
       VALUES($1,$2,$3,$4,'openai','本机模型',$5::jsonb,1,'succeeded','本机直连',$6)`,
      [
        randomUUID(),
        scope.userId,
        scope.assistantId,
        scope.conversationId,
        JSON.stringify(index === 4 ? { localBinding: first } : {}),
        new Date(time).toISOString(),
      ],
    )
  }
  expect((await runtime.log.search(scope)).map((row) => row.localBinding)).toEqual([null, first, second, null, first])
})
