import { randomUUID } from 'node:crypto'
import { afterAll, expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner } from '@aria/assistant-core'
import { createHttpApp } from './http.js'
import type { PluginPanel, Principal } from '@aria/contracts'

const db = await testDatabase()
const boot = () => createRuntime(db, demoProvider, '../../plugins', ['writing', 'clock', 'weather'])
const runtime = await boot()
const origin = 'http://localhost:3210'
const { app } = await createHttpApp({ db, runtime, origin })
await app.init()
const headers = { origin, 'x-csrf-token': (await app.inject({ url: '/api/session' })).json().csrf }
const life = { ...owner, assistantId: 'life' }
afterAll(async () => {
  await app.close()
  await runtime.stop()
  await db.close()
})
const get = async (assistant = 'main'): Promise<PluginPanel> => {
  const r = await app.inject({ url: '/api/plugins?assistant=' + assistant })
  expect(r.statusCode).toBe(200)
  return r.json()
}
const post = (payload: Record<string, unknown>, assistant = 'main') =>
  app.inject({ url: '/api/plugins?assistant=' + assistant, method: 'POST', headers, payload })
const ask = async (principal: Principal, text: string) => {
  const scope = { ...principal, conversationId: await runtime.commands.create(principal) }
  await runtime.commands.submit(scope, randomUUID(), text)
  await runtime.idle()
  return runtime.queries.snapshot(scope)
}

test('技能停用后不再命中、手动加载或越过助手范围，重启仍生效', async () => {
  const panel = await get()
  expect(panel.plugins.find((p) => p.id === 'writing')).toMatchObject({
    enabled: true,
    skills: [{ id: 'writing.polish' }],
    tools: [],
  })
  expect(JSON.stringify(panel)).not.toContain('instructions')
  const change = { id: 'writing', enabled: false, revision: panel.revision }
  expect((await post(change)).statusCode).toBe(200)
  expect((await post({ ...change, enabled: true })).statusCode).toBe(409)
  expect((await ask(owner, '帮我润色邮件')).task?.mode).toBe('general')
  expect((await ask(life, '帮我润色邮件')).task?.skill?.id).toBe('writing.polish')
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  await expect(runtime.commands.submit(scope, randomUUID(), '/skill writing.polish')).rejects.toThrow(
    'SKILL_UNAVAILABLE',
  )
  const other = await boot()
  try {
    expect((await other.plugins.list(owner)).plugins.find((p) => p.id === 'writing')?.enabled).toBe(false)
    expect((await other.plugins.list(life)).plugins.find((p) => p.id === 'writing')?.enabled).toBe(true)
  } finally {
    await other.stop()
  }
  expect((await runtime.devices.status(owner)).history.some((e) => e.event === 'plugin.disabled')).toBe(false)
  const history = (await get()).history
  expect(history.filter((e) => e.event === 'plugin.disabled')).toMatchObject([
    { assistantId: 'main', reference: 'writing' },
  ])
  expect((await post({ ...change, enabled: true, revision: (await get()).revision })).statusCode).toBe(200)
})
test('单个工具开关独立保存，恢复整个插件不替用户重新开启工具', async () => {
  let panel = await get()
  for (const [id, enabled] of [
    ['clock.now', false],
    ['clock', false],
    ['clock', true],
  ] as const) {
    const response = await post({ id, enabled, revision: panel.revision })
    expect(response.statusCode).toBe(200)
    panel = response.json()
  }
  expect(panel.plugins.find((p) => p.id === 'clock')).toMatchObject({
    enabled: true,
    tools: [{ id: 'clock.now', enabled: false, bound: true }],
  })
  expect((await ask(owner, '上海现在几点')).events.some((e) => e.type === 'tool.dispatched')).toBe(false)
  expect((await ask(life, '上海现在几点')).messages.at(-1)?.content).toContain('上海当地时间')
  expect((await post({ id: 'clock.now', enabled: true, revision: panel.revision })).statusCode).toBe(200)
  expect((await ask(owner, '上海现在几点')).messages.at(-1)?.content).toContain('上海当地时间')
})
test('拒绝跨站、未安装、未绑定或伪造身份的变更，写审计失败则回滚', async () => {
  const panel = await get()
  const payload = { id: 'clock', enabled: false, revision: panel.revision }
  expect((await app.inject({ url: '/api/plugins', method: 'POST', payload })).statusCode).toBe(403)
  expect((await post({ ...payload, assistantId: 'life' })).statusCode).toBe(400)
  expect((await post({ ...payload, id: 'unknown' })).statusCode).toBe(403)
  expect(panel.plugins.some((p) => p.id === 'aria-memory')).toBe(false)
  expect((await post({ ...payload, id: 'aria-memory' })).statusCode).toBe(403)
  expect((await post({ ...payload, id: 'weather.query', enabled: true })).statusCode).toBe(403)
  expect((await post(payload, 'other')).statusCode).toBe(403)
  await db.exec("ALTER TABLE audit_security ADD CONSTRAINT test_fail CHECK (reference <> 'clock') NOT VALID")
  try {
    await expect(runtime.plugins.change(owner, payload)).rejects.toThrow('AUDIT_FAILED')
    expect(await get()).toEqual(panel)
  } finally {
    await db.exec('ALTER TABLE audit_security DROP CONSTRAINT test_fail')
  }
})
test('并发保存同一版本时只允许一个变更，审计按助手独立取最近记录', async () => {
  const panel = await get()
  const results = await Promise.all(
    ['clock', 'writing'].map((id) => post({ id, enabled: false, revision: panel.revision })),
  )
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409])
  const next = await get()
  expect(next.revision).toBe(panel.revision + 1)
  expect(next.plugins.filter((p) => !p.enabled)).toHaveLength(1)
  expect((await get('life')).history).toHaveLength(0)
  const change = next.history[0]!
  await db
    .sql()
    .query(
      "INSERT INTO audit_security(user_id,assistant_id,revision,event,reference) SELECT $1,'life',n,'tool.disabled','clock.now' FROM generate_series(1,51) n",
      [owner.userId],
    )
  expect((await get()).history[0]).toEqual(change)
  expect((await get('life')).history).toHaveLength(50)
  expect((await post({ id: change.reference, enabled: true, revision: next.revision })).statusCode).toBe(200)
})
