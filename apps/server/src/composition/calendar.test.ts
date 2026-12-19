import { randomBytes, randomUUID } from 'node:crypto'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'
import { validateArtifact } from '@aria/assistant-core/distribution/format'
import { demoProvider } from '@aria/assistant-core/providers'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgDriver } from '@aria/assistant-core/platform/postgres'
import type { CalendarRequest, CalendarResult } from '@aria/assistant-core/contracts/devices'
import type { WriteAction } from '@aria/contracts'

const calendar = { id: '1'.repeat(32), alias: '个人日历' }
const key = randomBytes(32)
let db: Database, r: Runtime, scope: typeof owner & { conversationId: string }
let cleanupPg: (() => Promise<void>) | undefined
let now: number, effects: Map<string, string>, requests: CalendarRequest[], fault: string
const text = '2099-03-20 下午两点安排一小时写周报'
async function start(extra?: import('@aria/assistant-core/manifest').InstalledPlugin) {
  r = await createRuntime(db, demoProvider, '../../plugins', ['calendar', 'writing'], {
    bindings: ['calendar.create', 'calendar.free_busy'],
    ...(extra ? { installedSkills: () => [extra] } : {}),
    receiptKey: key,
    calendarNow: () => now,
    calendarTransport: {
      async calendar(q): Promise<CalendarResult> {
        expect(db.inTransaction).toBe(false)
        requests.push(q)
        if (fault === 'offline') throw Error('DEVICE_OFFLINE')
        if (q.mode === 'probe') return { code: 'FREE', start: q.params.start }
        if (q.mode === 'create') {
          if (fault === 'drop') throw Error('TIMEOUT')
          if (fault === 'conflict') return { code: 'PRECONDITION_CHANGED' }
          if (fault === 'before') throw Error('INTERRUPTED')
          if (effects.has(q.callId)) throw Error('DUPLICATE_WRITE')
          effects.set(q.callId, 'evt_1')
          if (fault === 'lost' || fault === 'unknown') throw Error('TIMEOUT')
          return { code: 'OK', receiptId: 'evt_1' }
        }
        if (fault === 'unknown') return { code: 'UNKNOWN' }
        if (fault === 'before') return { code: 'NOT_EXECUTED' }
        const receiptId = effects.get(q.callId)
        return receiptId ? { code: 'OK', receiptId } : { code: 'MISSING' }
      },
    },
  })
  await r.start()
}
async function setup() {
  await start()
  await db
    .sql()
    .query("UPDATE access_policies SET device_id='mac',name='个人电脑',calendar=$1,calendar_bound=true", [
      JSON.stringify(calendar),
    ])
  scope = { ...owner, conversationId: await r.commands.create(owner) }
}
beforeEach(async () => {
  now = Date.now()
  effects = new Map()
  requests = []
  fault = ''
  db = await testDatabase()
  await setup()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await r?.stop()
  await db.close()
  await cleanupPg?.()
  cleanupPg = undefined
})
const snapshot = () => r.queries.snapshot(scope)
async function send(query = text) {
  await r.commands.submit(scope, randomUUID(), query)
  await r.idle()
  return snapshot()
}
async function prepare() {
  const s = await send()
  expect(s.task?.status).toBe('waiting_confirmation')
  return s.task!.write!
}
function action(card: Awaited<ReturnType<typeof prepare>>, choice: WriteAction['choice'] = 'confirm'): WriteAction {
  return { callId: card.callId, revision: card.revision, actionId: randomUUID(), choice }
}
async function act(a: WriteAction) {
  await r.actions.act(scope, a)
  await r.idle()
  return snapshot()
}
const creates = () => requests.filter((q) => q.mode === 'create')
test('本机技能复用日历工具，记录真实技能，确认前不写入，重复确认不重发', async () => {
  const { plugin } = await validateArtifact(
    'plugin',
    {
      files: [
        {
          path: 'manifest.yaml',
          text: `schemaVersion: 1
id: demo
version: "2.1.0"
skills:
  - id: demo.reserve
    name: 安排周报
    description: 预留时间
    instructions: skills/reserve.md
    tools: [calendar.create]`,
        },
        { path: 'skills/reserve.md', text: '请预留写周报时间。' },
      ],
    },
    true,
  )
  await r.stop()
  await start(plugin)
  await send('/skill demo.reserve')
  const card = await prepare()
  expect(creates()).toHaveLength(0)
  const a = action(card)
  await act(a)
  await act(a)
  expect(creates()).toHaveLength(1)
  expect(await r.queries.toolCall(scope, card.callId)).toMatchObject({
    skillId: 'demo.reserve',
    version: '1.0.0',
    result: { receiptId: 'evt_1' },
  })
})
test('准备、冻结、回放，重复确认只写一次，审计和事件不带标题', async () => {
  const card = await prepare()
  expect(card.title).toBe('写周报')
  expect(card.calendar).toBe('个人日历')
  expect(card.end - card.start).toBe(3600000)
  expect(creates()).toHaveLength(0)
  expect((await snapshot()).task?.write).toEqual(card)
  await expect(r.actions.act({ ...scope, assistantId: 'life' }, action(card))).rejects.toThrow('NOT_FOUND')
  await expect(r.actions.act(scope, { ...action(card), title: '替换' } as WriteAction)).rejects.toThrow(
    'INVALID_MESSAGE',
  )
  const a = action(card)
  await Promise.all([r.actions.act(scope, a), r.actions.act(scope, a), r.actions.act(scope, action(card))])
  await r.idle()
  expect(creates()).toHaveLength(1)
  expect((await snapshot()).messages.at(-1)?.content).toContain('evt_1')
  expect((await r.queries.toolCall(scope, card.callId)).result).toEqual({ receiptId: 'evt_1' })
  const log = await r.audit.search(scope)
  expect(log.map((e) => e.event)).toEqual(
    expect.arrayContaining([
      'write.prepared',
      'write.confirmed',
      'write.dispatching',
      'write.succeeded',
      'write.duplicate',
    ]),
  )
  expect(
    JSON.stringify([log, (await snapshot()).events, (await db.sql().query('SELECT * FROM task_calendar')).rows]),
  ).not.toContain('写周报')
})
test('缺时长先追问，改口销毁旧卡，普通文本及取消不能代替确认', async () => {
  const s = await send('明天下午帮我留一段时间写周报')
  expect(s.messages.at(-1)?.content).toContain('多长')
  const a = (await send('一小时，尽量早点')).task!.write!
  expect(a.title).toBe('写周报')
  const b = (await send('改到三点')).task!.write!
  expect(b.start - a.start).toBe(3600000)
  await expect(r.actions.act(scope, action(a))).rejects.toThrow('STALE_REVISION')
  await act(action(b, 'cancel'))
  expect((await snapshot()).task?.status).toBe('cancelled')
  expect(creates()).toHaveLength(0)
})
test('权限开启先授权，授权不替代写确认，切换开关后旧确认失效', async () => {
  await r.devices.change(owner, {
    kind: 'permissions',
    enabled: true,
    revision: (await r.devices.status(owner)).revision,
  })
  const s = await send()
  const card = s.task!.permission!
  expect(requests).toHaveLength(0)
  await r.commands.decide(scope, {
    requestId: card.requestId,
    revision: card.revision,
    choice: 'once',
    actionId: randomUUID(),
  })
  await r.idle()
  const w = (await snapshot()).task!.write!
  expect(w).toBeDefined()
  await r.devices.change(owner, {
    kind: 'permissions',
    enabled: false,
    revision: (await r.devices.status(owner)).revision,
  })
  await expect(r.actions.act(scope, action(w))).rejects.toThrow('STALE_REVISION')
  expect(creates()).toHaveLength(0)
})
test('确认过期或执行时空档变化，不能创建', async () => {
  const a = await prepare()
  now = a.expiresAt + 1
  await expect(r.actions.act(scope, action(a))).rejects.toThrow('STALE_REVISION')
  const b = await prepare()
  fault = 'conflict'
  expect((await act(action(b))).task?.status).toBe('waiting_input')
  expect(effects.size).toBe(0)
})
test('写后断线，离线核对保持未知，重启重连只取原回执', async () => {
  const w = await prepare()
  fault = 'lost'
  expect((await act(action(w))).task?.status).toBe('reconciling')
  fault = 'offline'
  await expect(r.commands.remove(scope)).rejects.toThrow('WRITE_PENDING')
  await expect(send('/stop')).rejects.toThrow('WRITE_PENDING')
  expect((await act(action(w, 'reconcile'))).task?.status).toBe('reconciling')
  await r.stop()
  fault = ''
  await start()
  await r.idle()
  expect((await snapshot()).task?.status).toBe('completed')
  expect(creates()).toHaveLength(1)
  expect(effects.size).toBe(1)
  expect(requests.at(-1)).not.toHaveProperty('params')
  expect(requests.at(-1)).toMatchObject({ mode: 'lookup', paramsHash: expect.any(String) })
})
test('未送达只能在截止并留出时钟偏差后认定未执行', async () => {
  fault = 'drop'
  const w = await prepare()
  await act(action(w))
  expect((await act(action(w, 'reconcile'))).task?.status).toBe('reconciling')
  now += 120000
  expect((await act(action(w, 'reconcile'))).task?.status).toBe('failed')
  expect(creates()).toHaveLength(1)
})
test('写前崩溃有未执行证据，核对后不重发', async () => {
  fault = 'before'
  const w = await prepare()
  await act(action(w))
  expect((await act(action(w, 'reconcile'))).task?.status).toBe('failed')
  expect(effects.size).toBe(0)
  expect(creates()).toHaveLength(1)
})
test('无法核实保持待核对，用户可在截止后只结案一次', async () => {
  fault = 'unknown'
  const w = await prepare()
  await act(action(w))
  await expect(act(action(w, 'not_executed'))).rejects.toThrow('STALE_REVISION')
  now += 120000
  expect((await act(action(w, 'reconcile'))).task?.status).toBe('reconciling')
  const s = await act({ ...action(w, 'succeeded'), receiptId: 'evt_1' })
  expect(s.task?.status).toBe('completed')
  await act(action(w, 'not_executed'))
  expect((await snapshot()).task?.status).toBe('completed')
  expect(creates()).toHaveLength(1)
})
test('派发后结果审计失败，重启仅核对，不重新派发', async () => {
  const w = await prepare()
  await db.exec(
    "CREATE FUNCTION drop_success() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event='write.succeeded' THEN RETURN NULL; END IF; RETURN NEW; END $$; CREATE TRIGGER drop_success BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION drop_success()",
  )
  await act(action(w))
  await r.stop()
  await db.exec('DROP TRIGGER drop_success ON audit_events')
  await start()
  await r.idle()
  expect((await snapshot()).task?.status).toBe('completed')
  expect(creates()).toHaveLength(1)
})
test('确认审计被拒绝，卡片未被消费，无派发', async () => {
  const w = await prepare()
  await db.exec(
    "CREATE FUNCTION deny_confirm() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event='write.confirmed' THEN RETURN NULL; END IF; RETURN NEW; END $$; CREATE TRIGGER deny_confirm BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION deny_confirm()",
  )
  await expect(act(action(w))).rejects.toThrow('AUDIT_FAILED')
  expect((await snapshot()).task?.status).toBe('waiting_confirmation')
  expect(creates()).toHaveLength(0)
})
test('单独查询空闲只返回时段，不产生写确认', async () => {
  const s = await send('查询2099-03-20 下午两点日历是否空闲')
  expect(s.task?.status).toBe('completed')
  expect(s.messages.at(-1)?.content).toContain('空闲')
  expect(creates()).toHaveLength(0)
})
test.skipIf(!process.env.ARIA_TEST_DATABASE_URL)('PostgreSQL 并发确认与重启回执恢复', async () => {
  await r.stop()
  await db.close()
  const url = process.env.ARIA_TEST_DATABASE_URL!,
    schema = 'cal_' + randomUUID().replaceAll('-', '')
  const admin = new Database(createPgDriver(url))
  await admin.exec('CREATE SCHEMA ' + schema)
  db = new Database(createPgDriver(url, schema))
  cleanupPg = async () => {
    try {
      await admin.exec('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await admin.close()
    }
  }
  await setup()
  const w = await prepare()
  fault = 'lost'
  await Promise.all(Array.from({ length: 8 }, () => r.actions.act(scope, action(w))))
  await r.idle()
  await r.stop()
  fault = ''
  await start()
  await r.idle()
  expect((await snapshot()).task?.status).toBe('completed')
  expect(creates()).toHaveLength(1)
})

test('派发审计失败作废确认，恢复审计和重启后仍不执行', async () => {
  const w = await prepare()
  await db.exec(
    "CREATE FUNCTION deny_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event='write.dispatching' THEN RETURN NULL; END IF; RETURN NEW; END $$; CREATE TRIGGER deny_dispatch BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION deny_dispatch()",
  )
  const paused = await act(action(w))
  expect(paused.task?.write).toBeUndefined()
  expect(paused.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('AUDIT_FAILED')
  await r.stop()
  await db.exec('DROP TRIGGER deny_dispatch ON audit_events')
  await start()
  await r.idle()
  expect(creates()).toHaveLength(0)
})
test('服务在派发登记后退出，重启只核对原编号', async () => {
  const w = await prepare()
  // 在派发日志已提交、请求未送达时模拟中断，禁止补发。
  fault = 'drop'
  await db.exec(
    "CREATE FUNCTION deny_unknown() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event='write.unknown' THEN RETURN NULL; END IF; RETURN NEW; END $$; CREATE TRIGGER deny_unknown BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION deny_unknown()",
  )
  await act(action(w))
  await r.stop()
  await db.exec('DROP TRIGGER deny_unknown ON audit_events')
  now += 60000
  await start()
  await r.idle()
  expect((await snapshot()).task?.status).toBe('failed')
  expect(creates()).toHaveLength(1)
  expect(requests.at(-1)).toMatchObject({ mode: 'lookup', callId: w.callId })
  expect(effects.size).toBe(0)
})
test('确认动作强制同源校验、身份隔离和严格载荷，同动作重放不得派发', async () => {
  const { createHttpApp } = await import('./http.js')
  const origin = 'http://localhost:3210',
    { app } = await createHttpApp({ db, runtime: r, origin })
  await app.init()
  try {
    const w = await prepare(),
      payload = action(w)
    const headers = { origin, 'x-csrf-token': (await app.inject({ url: '/api/session' })).json().csrf }
    const url = '/api/conversations/' + scope.conversationId + '/actions'
    const post = (params: object, extra = '', h: Record<string, string> = headers) =>
      app.inject({ method: 'POST', url: url + extra, headers: h, payload: params })
    expect((await post(payload, '', { origin })).statusCode).toBe(403)
    expect((await post(payload, '', { ...headers, origin: 'https://other.invalid' })).statusCode).toBe(403)
    expect((await post(payload, '?assistant=life')).statusCode).toBe(404)
    expect((await post({ ...payload, params: { title: '任意' } })).statusCode).toBe(400)
    expect(creates()).toHaveLength(0)
    expect((await post(payload)).statusCode).toBe(204)
    await r.idle()
    expect((await post(payload)).statusCode).toBe(204)
    expect((await post({ ...payload, choice: 'edit' })).statusCode).toBe(409)
    expect(creates()).toHaveLength(1)
    expect((await r.audit.search(scope)).some((e) => e.event === 'write.duplicate')).toBe(true)
  } finally {
    await app.close()
  }
})
test('离线演示识别标题、时长及修改，查询忙闲不误判为创建', async () => {
  const a = await send('明天15:00 创建日程「项目评审」，30分钟')
  expect(a.task?.write?.title).toBe('项目评审')
  const b = await send('改为下午四点，时长改为四十五分钟')
  expect(b.task?.write?.title).toBe('项目评审')
  expect(b.task!.write!.end - b.task!.write!.start).toBe(2700000)
  await act(action(b.task!.write!, 'cancel'))
  const c = await send('帮我安排明天下午三点的会议，持续半小时')
  expect(c.task?.write?.title).toBe('会议')
})

test('按助手授权后，写入审计关联授权、确认、目标、耗时和回执，排除日程正文', async () => {
  await r.devices.change(owner, {
    kind: 'permissions',
    enabled: true,
    revision: (await r.devices.status(owner)).revision,
  })
  const card = (await send()).task!.permission!
  await r.commands.decide(scope, {
    actionId: randomUUID(),
    choice: 'task',
    requestId: card.requestId,
    revision: card.revision,
  })
  await r.idle()
  const w = (await snapshot()).task!.write!
  const a = action(w)
  await act(a)
  const records = await r.audit.search(scope)
  const done = records.find((e) => e.event === 'write.succeeded')
  expect(done?.evidence).toMatchObject({
    permissionsEnabled: true,
    grantId: card.requestId,
    deviceId: 'mac',
    calendarId: calendar.id,
    revision: w.revision,
    durationMs: expect.any(Number),
    confirmationRef: expect.any(String),
    receiptRef: expect.any(String),
  })
  expect(done?.evidence?.confirmationRef).toEqual(
    records.find((e) => e.event === 'write.confirmed')?.evidence?.confirmationRef,
  )
  expect(JSON.stringify(records)).not.toMatch(/写周报|evt_1|个人日历/)
})
test('人工结案没有设备回执时不得虚构回执编号', async () => {
  fault = 'unknown'
  const w = await prepare()
  await act(action(w))
  now += 90000
  const s = await act(action(w, 'succeeded'))
  expect(s.messages.at(-1)?.content).toContain('人工核对')
  expect(s.messages.at(-1)?.content).not.toContain('回执')
  expect(s.events.findLast((e) => e.type === 'write.reconciled')?.data.manual).toBe(true)
  expect((await r.queries.toolCall(scope, w.callId)).result).toEqual({ manual: true })
})

test('无效日期与过去时间不调用设备，不生成无法查看的工具明细', async () => {
  const s = await send('2001-12-01 下午两点安排一小时写周报')
  expect(requests).toHaveLength(0)
  expect(s.task?.write).toBeUndefined()
  expect(s.events.some((e) => e.type === 'tool.call')).toBe(false)
  expect(s.events.find((e) => e.type === 'tool.denied')?.data.code).toBe('INVALID_INPUT')
})
test('重复核对未知结果不重复推送待核对提示', async () => {
  fault = 'unknown'
  const w = await prepare()
  await act(action(w))
  const s = await act(action(w, 'reconcile'))
  expect(s.events.filter((e) => e.type === 'write.reconciling')).toHaveLength(1)
  expect(s.task?.status).toBe('reconciling')
})
test('启用日历时拒绝临时回执密钥，避免重启无法恢复', async () => {
  await expect(
    createRuntime(db, demoProvider, '../../plugins', ['calendar'], { bindings: ['calendar.create'] }),
  ).rejects.toThrow('INVALID_RECEIPT_KEY')
})
test('停用写入工具使未提交的确认立即失效，重新启用也不能复用旧确认', async () => {
  const card = await prepare()
  const panel = await r.plugins.list(owner)
  const off = await r.plugins.change(owner, { id: 'calendar.create', enabled: false, revision: panel.revision })
  expect((await snapshot()).task?.write).toBeUndefined()
  expect(off.plugins.find((p) => p.id === 'calendar')?.tools.find((t) => t.id === 'calendar.free_busy')?.enabled).toBe(
    true,
  )
  await r.plugins.change(owner, { id: 'calendar.create', enabled: true, revision: off.revision })
  await expect(r.actions.act(scope, action(card))).rejects.toThrow('STALE_REVISION')
  expect(creates()).toHaveLength(0)
})
