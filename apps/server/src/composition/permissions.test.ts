import { randomUUID } from 'node:crypto'
import { test, expect, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'

const db = await testDatabase()
let r: Runtime
async function change(enabled: boolean) {
  await r.devices.change(owner, { kind: 'permissions', enabled, revision: (await r.devices.status(owner)).revision })
}
async function ask() {
  const scope = { ...owner, conversationId: await r.commands.create(owner) }
  await r.commands.submit(scope, randomUUID(), '伦敦现在几点')
  await r.idle()
  const task = (await r.queries.snapshot(scope)).task!
  expect(task.status).toBe('waiting_permission')
  const { revision, requestId } = task.permission!
  return { scope, action: { revision, requestId, actionId: randomUUID(), choice: 'once' as const } }
}
beforeEach(async () => {
  r = await createRuntime(db, demoProvider, '../../plugins', ['clock'])
  await r.start()
  await change(false)
  await change(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await r.stop()
})
afterAll(async () => db.close())

test('开启后申请重启可恢复，审批通过无需第二次模型决策，重复动作不新增授权', async () => {
  const { scope, action } = await ask()
  await r.stop()
  r = await createRuntime(db, demoProvider, '../../plugins', ['clock'])
  await r.start()
  expect((await r.devices.status(owner)).enabled).toBe(true)
  expect((await r.queries.snapshot(scope)).task?.permission?.requestId).toBe(action.requestId)
  await Promise.all([r.commands.decide(scope, action), r.commands.decide(scope, action)])
  await r.idle()
  expect((await r.queries.snapshot(scope)).task?.status).toBe('completed')
  const { history } = await r.devices.status(owner)
  expect(history.some((item) => item.event.startsWith('permission.'))).toBe(false)
  expect(history.some((item) => item.event === 'settings.changed')).toBe(true)
  const saved = await db
    .sql()
    .query(
      "SELECT event, assistant_id FROM audit_security WHERE event IN ('permission.once','permission.replayed') ORDER BY seq",
    )
  expect(saved.rows).toEqual([
    { event: 'permission.once', assistant_id: 'main' },
    { event: 'permission.replayed', assistant_id: 'main' },
  ])
  const activities = (await r.queries.snapshot(scope)).events.filter((e) => e.type.startsWith('permission.'))
  expect(activities.map((e) => e.type)).toEqual(['permission.requested', 'permission.decided', 'permission.replayed'])
  expect(JSON.stringify(activities)).not.toContain(action.requestId)
  const attempts = await r.log.search(scope)
  expect(attempts.every((a) => Number.isFinite(Date.parse(String(a.startedAt))))).toBe(true)
  expect(JSON.stringify(history)).not.toContain(action.requestId)
  expect((await r.audit.search(scope)).map((e) => e.event)).toEqual([
    'tool.allowed',
    'tool.dispatched',
    'tool.succeeded',
  ])
  expect((await r.log.search(scope)).map((e) => e.action)).toEqual(['intent', 'call', 'finish'])
  await expect(r.commands.decide(scope, { ...action, choice: 'always' })).rejects.toThrow('ID_REUSED')
  const other = await ask()
  expect(
    (await r.queries.snapshot(other.scope)).events.filter((e) => e.type.startsWith('permission.')).map((e) => e.type),
  ).toEqual(['permission.requested'])
  expect(await r.audit.search(other.scope)).toHaveLength(0)
})
test('撤销持续授权、变更参数、助手切换、删除和过期均阻止旧卡派发', async () => {
  const a = await ask()
  await expect(
    r.commands.decide(a.scope, { ...a.action, params: { city: '纽约' } } as typeof a.action),
  ).rejects.toThrow('INVALID_MESSAGE')
  await r.commands.decide(a.scope, { ...a.action, choice: 'always' })
  await r.idle()
  const state = await r.devices.status(owner)
  await r.devices.change(owner, { kind: 'revokeGrant', grantId: state.grants[0]!.grantId, revision: state.revision })
  const b = await ask()
  await r.commands.leave('main')
  await expect(r.commands.decide(b.scope, b.action)).rejects.toThrow('STALE_REVISION')
  const c = await ask()
  await r.commands.submit(c.scope, 'new', '改成北京')
  await r.idle()
  await expect(r.commands.decide(c.scope, c.action)).rejects.toThrow('STALE_REVISION')
  await r.commands.remove(c.scope)
  await expect(r.commands.decide(c.scope, c.action)).rejects.toThrow('NOT_FOUND')
  const d = await ask()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 310000)
  await expect(r.commands.decide(d.scope, d.action)).rejects.toThrow('STALE_REVISION')
  expect((await r.audit.search(d.scope)).some((e) => e.event === 'tool.dispatched')).toBe(false)
})
test('零行审计使权限变更与批准整笔回滚，恢复后原申请仍可拒绝', async () => {
  const a = await ask()
  const s = await r.devices.status(owner)
  await db.exec(`CREATE FUNCTION skip_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
 CREATE TRIGGER skip_audit BEFORE INSERT ON audit_security FOR EACH ROW EXECUTE FUNCTION skip_audit();`)
  try {
    await expect(change(false)).rejects.toThrow('AUDIT_FAILED')
    await expect(r.commands.decide(a.scope, a.action)).rejects.toThrow('AUDIT_FAILED')
    expect((await r.devices.status(owner)).revision).toBe(s.revision)
    expect((await r.queries.snapshot(a.scope)).task?.permission?.requestId).toBe(a.action.requestId)
    expect(await r.audit.search(a.scope)).toHaveLength(0)
  } finally {
    await db.exec('DROP TRIGGER skip_audit ON audit_security;DROP FUNCTION skip_audit()')
  }
  await r.commands.decide(a.scope, { ...a.action, choice: 'deny' })
  expect((await r.audit.search(a.scope))[0]?.event).toBe('tool.denied')
  await expect(db.sql().query("UPDATE audit_security SET event='changed'")).rejects.toThrow(/APPEND_ONLY/)
})

test('单独新增日历插件保留已绑定的文件目录，不默认授予日历权限', async () => {
  await r.stop()
  const original = ['files.search', 'files.read']
  r = await createRuntime(db, demoProvider, '../../plugins', ['files'], { bindings: original })
  await db
    .sql()
    .query("UPDATE access_policies SET device_id='mac',name='Mac',root=$1,bound=true", [
      JSON.stringify({ id: 'a'.repeat(32), alias: '文件' }),
    ])
  await r.stop()
  r = await createRuntime(db, demoProvider, '../../plugins', ['files', 'calendar'], {
    receiptKey: Buffer.alloc(32, 1),
    bindings: [...original, 'calendar.free_busy', 'calendar.create'],
  })
  expect(await r.devices.status(owner)).toMatchObject({ bound: true, calendarBound: false, calendar: null })
  await r.stop()
  r = await createRuntime(db, demoProvider, '../../plugins', ['files', 'calendar'], {
    receiptKey: Buffer.alloc(32, 1),
    bindings: ['files.search', 'calendar.create'],
  })
  expect(await r.devices.status(owner)).toMatchObject({ bound: false, calendarBound: false })
})
