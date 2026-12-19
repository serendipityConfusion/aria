import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// 跨边界写入示例：确认已提交 → 派发标记 → 执行端外部写入 → 回执丢失 → 重连核对。
// 服务端、执行端（模拟个人电脑）、外部日历各自持久化，互不共享事务。
// 运行时不访问真实日历、文件或网络。时间由可控时钟提供，便于测试截止时间。

// ===== 1. 公共类型与时钟 =====
export type Clock = { now(): number }
export function manualClock(start = 1_700_000_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

export type WriteParams = Readonly<{ title: string; start: string }>
export type DispatchRequest = Readonly<{
  callId: string; attempt: 1; paramsHash: string; params: WriteParams; deadline: number
}>
export type ExecReport =
  | { callId: string; status: 'succeeded'; receiptId: string }
  | { callId: string; status: 'failed'; code: string }
  | { callId: string; status: 'unknown' }
  | { callId: string; status: 'no_record' }

export function hashParams(p: WriteParams): string {
  return createHash('sha256').update(JSON.stringify([p.title, p.start])).digest('hex')
}

// 时钟偏差余量。服务端只有在 deadline + 余量之后，才能把“执行端无记录”认定为未执行。
export const CLOCK_SKEW_MS = 5_000

// ===== 2. 外部日历（假第三方）=====
// idempotent=true：创建按幂等键去重，并支持按键查询。false：每次创建都新增，无法查询。
export class FakeCalendar {
  events: { key: string; eventId: string; title: string; start: string }[] = []
  idempotent: boolean
  constructor(idempotent = true) { this.idempotent = idempotent }
  create(key: string, p: WriteParams): string {
    const hit = this.idempotent ? this.events.find(e => e.key === key) : undefined
    if (hit) return hit.eventId
    const eventId = 'evt_' + (this.events.length + 1)
    this.events.push({ key, eventId, ...p })
    return eventId
  }
  lookup(key: string): string | null | 'unsupported' {
    if (!this.idempotent) return 'unsupported'
    return this.events.find(e => e.key === key)?.eventId ?? null
  }
}

// ===== 3. 执行端（个人电脑）=====
// 先持久化接收记录再写外部系统，按 callId 去重。callId 同时作为外部幂等键。
// crashPoint 模拟进程在外部写入前或写入后、保存回执前崩溃。新建实例即视为重启，本地库保留。
export type CrashPoint = 'before_write' | 'after_write' | null
type ExecRow = { params_hash: string; state: string; receipt_id: string | null; code: string | null }

export class Executor {
  private db: DatabaseSync
  private calendar: FakeCalendar
  private clock: Clock
  crashPoint: CrashPoint = null
  constructor(db: DatabaseSync, calendar: FakeCalendar, clock: Clock) {
    this.db = db; this.calendar = calendar; this.clock = clock
    db.exec(`CREATE TABLE IF NOT EXISTS exec_calls (
      call_id TEXT PRIMARY KEY, params_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('writing','done','failed')),
      receipt_id TEXT, code TEXT)`)
  }
  private row(callId: string): ExecRow | undefined {
    return this.db.prepare('SELECT params_hash,state,receipt_id,code FROM exec_calls WHERE call_id=?')
      .get(callId) as ExecRow | undefined
  }
  private settle(callId: string, state: 'done' | 'failed', receiptId: string | null, code: string | null) {
    const r = this.db.prepare("UPDATE exec_calls SET state=?,receipt_id=?,code=? WHERE call_id=? AND state='writing'")
      .run(state, receiptId, code, callId)
    if (r.changes !== 1) throw new Error('EXEC_STATE_CONFLICT')
  }

  handle(req: DispatchRequest): ExecReport {
    const { callId } = req
    if (hashParams(req.params) !== req.paramsHash) return { callId, status: 'failed', code: 'INVALID_INPUT' }
    const existing = this.row(callId)
    if (existing) {
      // 重复投递：参数不同直接拒绝，相同则返回已有结果，绝不再次写入。
      if (existing.params_hash !== req.paramsHash) return { callId, status: 'failed', code: 'PARAMS_MISMATCH' }
      return this.query(callId)
    }
    if (this.clock.now() > req.deadline) {
      // 迟到的请求永久拒绝，并留下记录，服务端之后查询能得到确定的“未执行”。
      this.db.prepare("INSERT INTO exec_calls VALUES (?,?,'failed',NULL,'DEADLINE_PASSED')").run(callId, req.paramsHash)
      return { callId, status: 'failed', code: 'DEADLINE_PASSED' }
    }
    this.db.prepare("INSERT INTO exec_calls VALUES (?,?,'writing',NULL,NULL)").run(callId, req.paramsHash)
    if (this.crashPoint === 'before_write') { this.crashPoint = null; throw new Error('CRASH') }
    const eventId = this.calendar.create(callId, req.params)
    if (this.crashPoint === 'after_write') { this.crashPoint = null; throw new Error('CRASH') }
    this.settle(callId, 'done', eventId, null)
    return { callId, status: 'succeeded', receiptId: eventId }
  }

  query(callId: string): ExecReport {
    const r = this.row(callId)
    if (!r) return { callId, status: 'no_record' }
    if (r.state === 'done') return { callId, status: 'succeeded', receiptId: r.receipt_id! }
    if (r.state === 'failed') return { callId, status: 'failed', code: r.code! }
    // 仍为 writing：上次在写入过程中崩溃，只能按幂等键向外部系统核对。
    const found = this.calendar.lookup(callId)
    if (found === 'unsupported') return { callId, status: 'unknown' }
    if (found === null) {
      this.settle(callId, 'failed', null, 'NOT_EXECUTED')
      return { callId, status: 'failed', code: 'NOT_EXECUTED' }
    }
    this.settle(callId, 'done', found, null)
    return { callId, status: 'succeeded', receiptId: found }
  }
}

// ===== 4. 服务端 =====
// 状态只能沿 confirmed → dispatching → succeeded / failed / reconciling 前进，reconciling 只能经核对结案。
// 派发只接受 confirmed，因此核对、恢复和重复回执都不可能触发第二次派发。
export type CallState = 'confirmed' | 'dispatching' | 'succeeded' | 'failed' | 'reconciling'
type CallRow = { state: CallState; params: string; params_hash: string; deadline: number | null }

export class Server {
  private db: DatabaseSync
  private link: LossyLink
  private clock: Clock
  crashAfterMark = false   // 模拟服务端在持久化派发标记后、发送前崩溃
  budgetMs = 35_000        // 派发 + 执行预算，决定本次尝试的 deadline
  constructor(db: DatabaseSync, link: LossyLink, clock: Clock) {
    this.db = db; this.link = link; this.clock = clock
    db.exec(`CREATE TABLE IF NOT EXISTS calls (
        call_id TEXT PRIMARY KEY, params TEXT NOT NULL, params_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('confirmed','dispatching','succeeded','failed','reconciling')),
        deadline INTEGER, receipt_id TEXT, code TEXT);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, call_id TEXT NOT NULL, event TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL);`)
  }
  private tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const r = work(); this.db.exec('COMMIT'); return r } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw e
    }
  }
  private audit(callId: string, event: string, reason: string) {
    const r = this.db.prepare('INSERT INTO audit(call_id,event,reason,at) VALUES (?,?,?,?)')
      .run(callId, event, reason, this.clock.now())
    if (r.changes !== 1) throw new Error('AUDIT_UNAVAILABLE')
  }
  // 独立提交：记录“没有发生状态变化”的事实，不随任何业务事务回滚。
  private auditDetached(callId: string, event: string, reason: string) {
    try { this.audit(callId, event, reason) } catch { console.error('AUDIT_UNAVAILABLE') }
  }
  private row(callId: string): CallRow | undefined {
    return this.db.prepare('SELECT state,params,params_hash,deadline FROM calls WHERE call_id=?').get(callId) as CallRow | undefined
  }
  // 条件更新 + 审计在同一事务。前置状态不符时返回 false，什么都不写。
  private move(callId: string, from: CallState[], to: CallState,
               extra: { receiptId?: string; code?: string; deadline?: number }, event: string, reason: string): boolean {
    return this.tx(() => {
      const r = this.db.prepare(`UPDATE calls SET state=?, receipt_id=coalesce(?,receipt_id), code=coalesce(?,code),
          deadline=coalesce(?,deadline) WHERE call_id=? AND state IN (${from.map(() => '?').join(',')})`)
        .run(to, extra.receiptId ?? null, extra.code ?? null, extra.deadline ?? null, callId, ...from)
      if (r.changes !== 1) return false
      this.audit(callId, event, reason)
      return true
    })
  }
  private absorb(r: ExecReport, via: 'receipt' | 'reconcile'): boolean {
    const from: CallState[] = ['dispatching', 'reconciling']
    const done = via === 'reconcile' ? 'write.reconciled' : null
    if (r.status === 'succeeded') return this.move(r.callId, from, 'succeeded', { receiptId: r.receiptId }, done ?? 'write.succeeded', 'RECEIPT')
    if (r.status === 'failed') return this.move(r.callId, from, 'failed', { code: r.code }, done ?? 'write.failed', r.code)
    if (r.status === 'unknown') return this.move(r.callId, ['dispatching'], 'reconciling', {}, 'write.unknown', 'EXECUTOR_UNSURE')
    return false
  }

  state(callId: string) {
    return this.db.prepare('SELECT state,receipt_id AS receiptId,code FROM calls WHERE call_id=?').get(callId)
  }
  // 写入确认事务已提交（见 audited-write.mts）。这里只保存待派发记录。
  confirm(params: WriteParams): string {
    const callId = randomUUID()
    this.tx(() => {
      this.db.prepare("INSERT INTO calls(call_id,params,params_hash,state) VALUES (?,?,?,'confirmed')")
        .run(callId, JSON.stringify(params), hashParams(params))
      this.audit(callId, 'write.confirmed', 'USER_ACTION')
    })
    return callId
  }
  dispatch(callId: string) {
    const deadline = this.clock.now() + this.budgetMs
    if (!this.move(callId, ['confirmed'], 'dispatching', { deadline }, 'write.dispatching', 'MARKED')) {
      this.auditDetached(callId, 'write.duplicate', 'NOT_DISPATCHABLE')
      return this.state(callId)
    }
    if (this.crashAfterMark) { this.crashAfterMark = false; throw new Error('SERVER_CRASH') }
    const row = this.row(callId)!
    const res = this.link.send({ callId, attempt: 1, paramsHash: row.params_hash, params: JSON.parse(row.params), deadline })
    if (!res) this.move(callId, ['dispatching'], 'reconciling', {}, 'write.unknown', 'NO_RESPONSE')
    else this.absorb(res, 'receipt')
    return this.state(callId)
  }
  // 执行端重连后主动补送的回执。重复或迟到的只记一条 duplicate，不推进状态。
  receive(r: ExecReport) {
    if (!this.absorb(r, 'receipt')) this.auditDetached(r.callId, 'write.duplicate', 'LATE_OR_REPEATED')
    return this.state(r.callId)
  }
  // 只查询原调用，从不重发。
  reconcile(callId: string) {
    const row = this.row(callId)
    if (row?.state !== 'reconciling') return this.state(callId)
    const r = this.link.query(callId)
    if (!r || r.status === 'unknown') return this.state(callId)   // 执行端离线或外部无法查证：保持待核对
    if (r.status === 'no_record') {
      // 请求可能仍在途中。过了 deadline + 时钟余量，执行端会拒绝它，此时才能认定未执行。
      if (this.clock.now() <= row.deadline! + CLOCK_SKEW_MS) return this.state(callId)
      this.move(callId, ['reconciling'], 'failed', { code: 'NOT_EXECUTED' }, 'write.reconciled', 'NOT_DELIVERED')
    } else this.absorb(r, 'reconcile')
    return this.state(callId)
  }
  // 服务端重启：派发标记已落库但不知道是否发出，一律转为待核对，不重发。
  recover(): string[] {
    const rows = this.db.prepare("SELECT call_id FROM calls WHERE state='dispatching'").all() as { call_id: string }[]
    for (const { call_id } of rows) this.move(call_id, ['dispatching'], 'reconciling', {}, 'write.unknown', 'SERVER_RESTART')
    return rows.map(r => r.call_id)
  }
  // 外部系统无法查询时，由用户在 Web 上人工核对后结案。
  resolveManually(callId: string, outcome: 'succeeded' | 'not_executed', receiptId?: string) {
    const ok = outcome === 'succeeded'
      ? this.move(callId, ['reconciling'], 'succeeded', { receiptId: receiptId ?? 'manual' }, 'write.reconciled', 'MANUAL_SUCCEEDED')
      : this.move(callId, ['reconciling'], 'failed', { code: 'NOT_EXECUTED' }, 'write.reconciled', 'MANUAL_NOT_EXECUTED')
    if (!ok) this.auditDetached(callId, 'write.duplicate', 'NOT_RECONCILING')
    return this.state(callId)
  }
}

// ===== 5. 有损链路 =====
// 每个开关只作用于下一次消息。执行端抛出 CRASH 视为进程崩溃，服务端收不到任何回复。
export class LossyLink {
  offline = false
  dropNextRequest = false
  dropNextResponse = false
  executor: () => Executor
  constructor(executor: () => Executor) { this.executor = executor }
  send(req: DispatchRequest): ExecReport | null {
    if (this.offline) return null
    if (this.dropNextRequest) { this.dropNextRequest = false; return null }
    let res: ExecReport
    try { res = this.executor().handle(req) } catch (e) {
      if (e instanceof Error && e.message === 'CRASH') return null
      throw e
    }
    if (this.dropNextResponse) { this.dropNextResponse = false; return null }
    return res
  }
  query(callId: string): ExecReport | null {
    return this.offline ? null : this.executor().query(callId)
  }
}

// ===== 6. 演示入口 =====
// 演示“外部已写入、回执丢失 → 执行端离线 → 重连核对”，逐行打印服务端审计，最后打印结果。
if (import.meta.main) {
  const clock = manualClock()
  const calendar = new FakeCalendar()
  const executor = new Executor(new DatabaseSync(':memory:'), calendar, clock)
  const link = new LossyLink(() => executor)
  const db = new DatabaseSync(':memory:')
  const server = new Server(db, link, clock)
  const callId = server.confirm({ title: '写周报', start: '2026-12-14T14:00:00+08:00' })
  link.dropNextResponse = true
  server.dispatch(callId)
  link.offline = true
  server.reconcile(callId)
  link.offline = false
  server.reconcile(callId)
  server.dispatch(callId)
  for (const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) console.log(JSON.stringify(row))
  console.log(JSON.stringify({ final: { ...server.state(callId) }, calendarEvents: calendar.events.length }))
}
