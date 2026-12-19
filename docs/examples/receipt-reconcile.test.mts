import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CLOCK_SKEW_MS, Executor, FakeCalendar, LossyLink, Server, hashParams, manualClock } from './receipt-reconcile.mts'

const params = { title: '写周报', start: '2026-12-14T14:00:00+08:00' }

function fixture(idempotent = true) {
  const clock = manualClock()
  const calendar = new FakeCalendar(idempotent)
  const execDb = new DatabaseSync(':memory:')
  const box = { executor: new Executor(execDb, calendar, clock) }
  const link = new LossyLink(() => box.executor)
  const db = new DatabaseSync(':memory:')
  const server = new Server(db, link, clock)
  return {
    clock, calendar, box, link, db, server,
    restartExecutor: () => { box.executor = new Executor(execDb, calendar, clock) },
    pastDeadline: () => clock.advance(server.budgetMs + CLOCK_SKEW_MS + 1),
    events: () => db.prepare('SELECT event, reason FROM audit ORDER BY id').all() as { event: string; reason: string }[],
    deadline: (id: string) => (db.prepare('SELECT deadline FROM calls WHERE call_id=?').get(id) as { deadline: number }).deadline,
  }
}
const plain = (v: unknown) => ({ ...(v as object) })

test('回执丢失：离线时保持待核对，重连后取得原回执，日程只创建一次', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.link.dropNextResponse = true
  assert.equal(f.server.dispatch(id)?.state, 'reconciling')
  f.link.offline = true
  assert.equal(f.server.reconcile(id)?.state, 'reconciling')
  f.link.offline = false
  assert.deepEqual(plain(f.server.reconcile(id)), { state: 'succeeded', receiptId: 'evt_1', code: null })
  assert.equal(f.server.dispatch(id)?.state, 'succeeded')
  assert.equal(f.calendar.events.length, 1)
  assert.deepEqual(f.events().map(e => e.event),
    ['write.confirmed', 'write.dispatching', 'write.unknown', 'write.reconciled', 'write.duplicate'])
})

test('请求未送达：截止前不下结论，截止后判定未执行，迟到的原请求被执行端拒绝', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.link.dropNextRequest = true
  assert.equal(f.server.dispatch(id)?.state, 'reconciling')
  assert.equal(f.server.reconcile(id)?.state, 'reconciling')
  f.pastDeadline()
  assert.deepEqual(plain(f.server.reconcile(id)), { state: 'failed', receiptId: null, code: 'NOT_EXECUTED' })
  const late = f.box.executor.handle({ callId: id, attempt: 1, paramsHash: hashParams(params), params, deadline: f.deadline(id) })
  assert.deepEqual(late, { callId: id, status: 'failed', code: 'DEADLINE_PASSED' })
  assert.equal(f.calendar.events.length, 0)
})

test('执行端在外部写入后、保存回执前崩溃：重启后按幂等键查到原日程', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.box.executor.crashPoint = 'after_write'
  assert.equal(f.server.dispatch(id)?.state, 'reconciling')
  f.restartExecutor()
  assert.deepEqual(plain(f.server.reconcile(id)), { state: 'succeeded', receiptId: 'evt_1', code: null })
  assert.equal(f.calendar.events.length, 1)
})

test('执行端在外部写入前崩溃：核对证明未执行，之后也不会重发', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.box.executor.crashPoint = 'before_write'
  f.server.dispatch(id)
  f.restartExecutor()
  assert.equal(f.server.reconcile(id)?.code, 'NOT_EXECUTED')
  assert.equal(f.server.dispatch(id)?.state, 'failed')
  assert.equal(f.calendar.events.length, 0)
})

test('外部系统无法查询：超过截止时间仍保持待核对，只能人工结案一次', () => {
  const f = fixture(false)
  const id = f.server.confirm(params)
  f.box.executor.crashPoint = 'after_write'
  f.server.dispatch(id)
  f.restartExecutor()
  f.pastDeadline()
  assert.equal(f.server.reconcile(id)?.state, 'reconciling')
  assert.deepEqual(plain(f.server.resolveManually(id, 'succeeded', 'evt_1')), { state: 'succeeded', receiptId: 'evt_1', code: null })
  assert.equal(f.server.resolveManually(id, 'not_executed')?.state, 'succeeded')
  assert.equal(f.events().at(-1)?.reason, 'NOT_RECONCILING')
  assert.equal(f.calendar.events.length, 1)
})

test('服务端在派发标记后崩溃：重启转为待核对，不重发，截止后判定未执行', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.server.crashAfterMark = true
  assert.throws(() => f.server.dispatch(id), /SERVER_CRASH/)
  const restarted = new Server(f.db, f.link, f.clock)
  assert.deepEqual(restarted.recover(), [id])
  assert.equal(restarted.reconcile(id)?.state, 'reconciling')
  f.pastDeadline()
  assert.equal(restarted.reconcile(id)?.code, 'NOT_EXECUTED')
  assert.ok(f.events().some(e => e.event === 'write.unknown' && e.reason === 'SERVER_RESTART'))
  assert.equal(f.calendar.events.length, 0)
})

test('重复和迟到的回执只记一条 duplicate，不改变已结案的状态', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  assert.equal(f.server.dispatch(id)?.state, 'succeeded')
  f.server.receive({ callId: id, status: 'succeeded', receiptId: 'evt_1' })
  assert.deepEqual(plain(f.server.receive({ callId: id, status: 'failed', code: 'TIMEOUT' })),
    { state: 'succeeded', receiptId: 'evt_1', code: null })
  assert.deepEqual(f.events().slice(-2).map(e => e.reason), ['LATE_OR_REPEATED', 'LATE_OR_REPEATED'])
})

test('执行端对重复投递去重，参数被替换时拒绝；审计不含业务正文', () => {
  const f = fixture()
  const id = f.server.confirm(params)
  f.server.dispatch(id)
  const deadline = f.deadline(id)
  const same = f.box.executor.handle({ callId: id, attempt: 1, paramsHash: hashParams(params), params, deadline })
  assert.deepEqual(same, { callId: id, status: 'succeeded', receiptId: 'evt_1' })
  const other = { ...params, title: '别的内容' }
  const swapped = f.box.executor.handle({ callId: id, attempt: 1, paramsHash: hashParams(other), params: other, deadline })
  assert.deepEqual(swapped, { callId: id, status: 'failed', code: 'PARAMS_MISMATCH' })
  assert.equal(f.calendar.events.length, 1)
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM audit').all()).includes('写周报'))
})
