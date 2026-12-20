import { randomUUID } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { fingerprint } from '../../../platform/hash.js'
import type { Scope } from '../../../platform/scope.js'
import type { ReadAccess } from '../../access/contract/index.js'
import type { CalendarLedger, CalendarCall } from '../../tasks/contract/index.js'
import { isCalendarAccessError } from '../../devices/contract/index.js'
import type { CalendarTransport, CalendarRequest, CalendarResult } from '../../devices/contract/index.js'
import type { SkillCatalog, ToolDecl } from '../../plugins/contract/index.js'
import type { CalendarJob, CalendarTools, CalendarUpdate, ProposedRead, ToolUpdate } from '../contract/index.js'
import type { ToolCallDetail, WriteAction, PermissionCard, PermissionChoice } from '@aria/contracts'

export function calendarTool(t: ToolDecl, version: string) {
  const { id, effect, permission, target, longRunning, egress, ...schema } = t
  if (target !== 'device' || version !== '1.0.0' || longRunning || egress.kind !== 'none') return false
  if (id === 'calendar.create')
    return (
      effect === 'write' &&
      permission === 'calendar.write' &&
      fingerprint(schema) === '81100f7d7f95a48944e2b39f7a7e87135e44492316f5814cd9faeda1a2714346'
    )
  return (
    id === 'calendar.free_busy' &&
    effect === 'read' &&
    permission === 'calendar.read_free_busy' &&
    fingerprint(schema) === 'c13f5c2a5f06553f3a486aa0dd05cba0581a5ca82a2088a0caea47bf00bbfecd'
  )
}
const local = (ms: number) => new Date(ms + 28800000).toISOString().slice(0, 16)
function parseTime(input: string) {
  const n = Date.parse(input + ':00+08:00')
  if (!Number.isFinite(n) || local(n) !== input) throw Error('INVALID_INPUT')
  return n
}
const resource = (c: CalendarCall) => ({
  taskId: c.taskId,
  callId: c.callId,
  params: { calendarId: c.calendarId },
  ...(c.scope.conversationId.startsWith('codex:') ? { recipient: c.scope.conversationId } : {}),
})
const view = (c: CalendarCall): CalendarUpdate => ({
  callId: c.callId,
  stepId: c.stepId,
  taskId: c.taskId,
  tool: c.tool,
  phase: c.phase,
  ...(c.code ? { code: c.code } : {}),
})
const write = (c: CalendarCall) => c.tool === 'calendar.create'
const skew = 5000,
  ttl = 300000,
  budget = 30000
function summary(c: CalendarCall) {
  const time = local(c.params.start).replace('T', ' ') + ' 至 ' + local(c.params.end).replace('T', ' ') + '（上海时间）'
  return write(c)
    ? '已在「' +
        c.calendar +
        '」创建「' +
        c.params.title +
        '」，' +
        time +
        '。' +
        (c.receiptId ? '回执 ' + c.receiptId : '')
    : '「' + c.calendar + '」空闲时段为 ' + time + '。'
}
export class CalendarService implements CalendarTools {
  constructor(
    private ledger: CalendarLedger,
    private access: ReadAccess,
    private catalog: SkillCatalog,
    private device: CalendarTransport,
    private profileId: (scope: Scope) => string,
    private now: () => number,
  ) {}
  private check(scope: Scope, tool: string, r?: ReturnType<typeof resource>) {
    const create = tool === 'calendar.create'
    return this.access.check({
      scope,
      profileId: this.profileId(scope),
      operation: create ? 'tool_write' : 'tool_read',
      toolId: tool,
      target: 'device',
      permission: create ? 'calendar.write' : 'calendar.read_free_busy',
      ...(r ? { resource: r } : {}),
    })
  }
  private async current(c: CalendarCall) {
    const d = await this.check(c.scope, c.tool, resource(c))
    const loaded = await this.catalog.load({
      assistant: c.scope,
      skillId: c.skillId ?? 'calendar.schedule',
      version: c.skillVersion ?? c.version,
    })
    return (
      d.decision === 'allow' &&
      d.policyRevision === c.policyRevision &&
      d.calendar?.id === c.calendarId &&
      d.calendar.deviceId === c.deviceId &&
      loaded.ok &&
      loaded.skill.tools.some((t) => t.id === c.tool && calendarTool(t, c.version))
    )
  }
  async plan(i: ProposedRead, reminder?: number): Promise<ToolUpdate> {
    const { scope, toolId: tool, stepId, taskId, revision } = i
    const loaded = await this.catalog.load({ assistant: scope, skillId: i.skillId, version: i.version })
    const decl = loaded.ok && loaded.skill.tools.find((t) => t.id === tool)
    if (
      !decl ||
      !loaded.ok ||
      !calendarTool(decl, loaded.skill.toolVersions?.[tool] ?? i.version) ||
      (tool !== 'calendar.create' && tool !== 'calendar.free_busy')
    )
      throw Error('INVALID_INPUT')
    const check = await this.check(scope, tool)
    if (!check.calendar) throw Error('PERMISSION_DENIED')
    const { deviceId, device, id: calendarId, alias: calendar } = check.calendar
    const callId = randomUUID(),
      createdAt = this.now()
    const c: CalendarCall = {
      permissionsEnabled: check.calendar.permissionsEnabled,
      scope,
      callId,
      stepId,
      taskId,
      revision,
      tool,
      version: '1.0.0',
      skillId: i.skillId,
      skillVersion: i.version,
      deviceId,
      device,
      calendarId,
      calendar,
      policyRevision: check.policyRevision,
      phase: 'preparing',
      createdAt,
      expiresAt: createdAt + ttl,
      deadline: 0,
      sentAt: 0,
      finishedAt: 0,
      params: { start: 0, end: 0, until: 0 },
    }
    const data = { callId, toolId: tool, target: 'device', version: c.version, attempt: 0 }
    const base: ToolUpdate = { taskId, stepId, notices: [{ type: 'tool.call', data }] }
    const reject = async (code: string): Promise<ToolUpdate> => {
      await this.ledger.audit(c, 'tool.denied', code)
      return {
        taskId,
        stepId,
        notices: [{ type: 'tool.denied', data: { ...data, policyRevision: c.policyRevision, code } }],
        final: code,
      }
    }
    try {
      if (!new Ajv2020({ strict: true, ownProperties: true }).compile(decl.inputSchema)(i.params)) throw Error()
      const p = i.params as { start: string; duration: number; title?: string; until?: string }
      const start = parseTime(p.start),
        end = start + p.duration * 60000,
        until = p.until ? parseTime(p.until) : end
      if (
        start <= createdAt ||
        (reminder !== undefined &&
          (!write(c) || ![0, 5, 10, 15, 30, 60].includes(reminder) || start - reminder * 60000 <= createdAt)) ||
        end > until ||
        until - start > 86400000 ||
        (write(c) && (!p.title?.trim() || !p.title.isWellFormed()))
      )
        throw Error()
      c.params = {
        start,
        end,
        until,
        ...(reminder !== undefined && { reminder }),
        ...(p.title ? { title: p.title.trim() } : {}),
      }
    } catch {
      return reject('INVALID_INPUT')
    }
    const d = await this.check(scope, tool, resource(c))
    if (d.decision === 'deny' || d.policyRevision !== c.policyRevision) {
      return reject('PERMISSION_DENIED')
    }
    if (d.grantId) c.grantId = d.grantId
    if (d.decision === 'request') c.phase = 'permission'
    await this.ledger.insert(c)
    await this.ledger.audit(
      c,
      write(c) ? 'write.checked' : 'tool.allowed',
      d.decision === 'request' ? 'PERMISSION_REQUIRED' : 'OK',
    )
    if (d.decision === 'request')
      base.permission = await this.access.request(
        scope,
        tool,
        resource(c),
        revision + 1,
        c.policyRevision,
        decl.permissionReason,
      )
    return base
  }
  async review(scope: Scope, card: PermissionCard, choice: PermissionChoice, revision: number): Promise<ToolUpdate> {
    const c = await this.ledger.get(scope)
    if (
      !c ||
      c.callId !== card.callId ||
      c.phase !== 'permission' ||
      c.revision + 1 !== card.revision ||
      c.tool !== card.toolId
    )
      throw Error('STALE_REVISION')
    const policyRevision = await this.access.review(scope, card, resource(c), choice)
    if (choice === 'deny') await this.cancel(scope, 'PERMISSION_DENIED')
    else
      await this.ledger.move(
        c,
        { phase: 'preparing', grantId: card.requestId, revision, policyRevision },
        write(c) ? 'write.checked' : 'tool.allowed',
        'OK',
      )
    return { taskId: c.taskId, stepId: c.stepId, notices: [] }
  }
  async card(scope: Scope) {
    const c = await this.ledger.get(scope)
    if (
      !c ||
      !write(c) ||
      c.phase === 'permission' ||
      c.phase === 'preparing' ||
      c.phase === 'cancelled' ||
      c.phase === 'succeeded' ||
      c.phase === 'failed'
    )
      return null
    const { callId, revision, policyRevision, expiresAt, device, calendar, phase, params } = c
    return {
      callId,
      revision,
      policyRevision,
      expiresAt,
      device,
      calendar,
      phase,
      manualAfter: c.deadline + skew,
      title: params.title!,
      ...(params.reminder !== undefined && { reminder: params.reminder }),
      start: params.start,
      end: params.end,
    }
  }
  async detail(scope: Scope, callId: string): Promise<ToolCallDetail | null> {
    const c = await this.ledger.get(scope, callId)
    if (!c) return null
    const { params, phase } = c
    const terminal = phase === 'succeeded' || phase === 'failed' || phase === 'cancelled'
    return {
      callId,
      toolId: c.tool,
      skillId: c.skillId ?? 'calendar.schedule',
      version: c.version,
      target: 'device',
      policyRevision: c.policyRevision,
      status: terminal ? phase : c.sentAt ? 'running' : 'pending',
      code: c.code ?? null,
      policy: { maxRetries: 0, dispatchTimeoutMs: budget, executionTimeoutMs: budget },
      params: {
        calendar: c.calendar,
        start: local(params.start),
        end: local(params.end),
        ...(params.reminder !== undefined && { reminder: params.reminder }),
        ...(params.title ? { title: params.title } : {}),
      },
      result:
        c.code === 'MANUAL_SUCCEEDED'
          ? { manual: true, ...(c.receiptId ? { receiptId: c.receiptId } : {}) }
          : c.receiptId
            ? { receiptId: c.receiptId }
            : phase === 'succeeded'
              ? { start: local(params.start), end: local(params.end) }
              : null,
      attempts: c.sentAt
        ? [
            {
              attempt: 1,
              startedAt: new Date(c.sentAt).toISOString(),
              durationMs: c.finishedAt ? Math.max(0, c.finishedAt - c.sentAt) : null,
              phase: null,
              code: c.code ?? null,
            },
          ]
        : [],
    }
  }
  async cancel(scope: Scope, reason: string) {
    const c = await this.ledger.get(scope)
    if (!c) return null
    if (c.phase === 'dispatching' || c.phase === 'reconciling') throw Error('WRITE_PENDING')
    return view(
      await this.ledger.move(
        c,
        { phase: 'cancelled', finishedAt: this.now(), code: reason },
        write(c) ? (reason === 'CANCELLED' ? 'write.denied' : 'write.invalidated') : 'tool.cancelled',
        reason,
      ),
    )
  }
  outstanding(kind: 'confirmation' | 'reconciliation') {
    return this.ledger.outstanding(kind)
  }
  async expired(scope: Scope) {
    const c = await this.ledger.get(scope)
    return (
      !!c &&
      (c.phase === 'prepared' || c.phase === 'confirmed') &&
      (this.now() >= c.expiresAt || !(await this.current(c)))
    )
  }
  async replay(scope: Scope, callId: string) {
    const c = await this.ledger.get(scope, callId)
    if (c && write(c)) await this.ledger.audit(c, 'write.duplicate', 'ACTION_REPLAY')
  }
  async blockOnAuditFailure(scope: Scope) {
    const c = await this.ledger.get(scope)
    if (!c || !['preparing', 'confirmed'].includes(c.phase)) return null
    return this.cancel(scope, 'AUDIT_FAILED')
  }
  async act(scope: Scope, a: WriteAction, taskId: string | null, revision: number) {
    const c = await this.ledger.get(scope, a.callId)
    if (!c || !write(c)) return 'stale' as const
    const late = async () => {
      await this.ledger.audit(c, 'write.duplicate', 'STALE_REVISION')
      return 'stale' as const
    }
    if (c.revision !== a.revision || c.phase === 'cancelled') return late()
    if (
      c.phase === 'succeeded' ||
      c.phase === 'failed' ||
      (a.choice === 'confirm' && ['confirmed', 'dispatching', 'reconciling'].includes(c.phase))
    ) {
      await this.ledger.audit(c, 'write.duplicate', 'ALREADY_CONSUMED')
      return 'duplicate' as const
    }
    if (taskId !== c.taskId || revision !== c.revision) return late()
    if (c.phase === 'reconciling') {
      if (a.choice === 'reconcile') return 'lookup' as const
      if (this.now() <= c.deadline + skew || !['succeeded', 'not_executed'].includes(a.choice)) return late()
      const u =
        a.choice === 'succeeded'
          ? await this.succeeded(c, a.receiptId, true)
          : await this.failed(c, 'NOT_EXECUTED', true)
      return { ...u, manual: true, reconciled: true }
    }
    if (c.phase !== 'prepared' || !['confirm', 'edit', 'cancel'].includes(a.choice)) return late()
    if (a.choice !== 'confirm') return (await this.cancel(scope, a.choice === 'edit' ? 'EDIT' : 'CANCELLED'))!
    if (this.now() >= c.expiresAt || !(await this.current(c))) return (await this.cancel(scope, 'STALE_REVISION'))!
    return view(
      await this.ledger.move(
        c,
        { phase: 'confirmed', confirmationRef: fingerprint([c.callId, a.actionId]) },
        'write.confirmed',
        'CONFIRMED',
      ),
    )
  }
  async claim(scope: Scope, taskId: string, revision: number): Promise<CalendarJob | CalendarUpdate | null> {
    let c = await this.ledger.get(scope)
    if (!c || c.taskId !== taskId || c.phase === 'permission' || c.phase === 'prepared') return null
    const recovered = c.phase === 'dispatching'
    if (recovered) c = await this.ledger.move(c, { phase: 'reconciling' }, 'write.unknown', 'SERVER_RESTART')
    const mode = c.phase === 'reconciling' ? 'lookup' : c.phase === 'confirmed' ? 'create' : 'probe'
    const now = this.now()
    if (mode === 'lookup') {
      await this.ledger.audit(c, 'write.lookup', 'CHECK_RECEIPT')
    } else {
      if (c.revision !== revision || c.expiresAt <= now || c.params.start <= now || !(await this.current(c)))
        return this.cancel(scope, 'STALE_REVISION')
      if (mode === 'create') {
        c = await this.ledger.move(
          c,
          { phase: 'dispatching', sentAt: now, deadline: Math.min(c.expiresAt, now + budget) },
          'write.dispatching',
          'DISPATCH',
        )
      } else await this.ledger.audit(c, 'tool.dispatched', 'CHECK_SLOT')
    }
    const { deviceId, calendarId, callId, tool, version, params, policyRevision } = c
    const time = { start: params.start, end: params.end, until: params.until }
    const meta = {
      deviceId,
      calendarId,
      callId,
      tool,
      version,
      taskId,
      revision: policyRevision,
      assistantId: scope.assistantId,
      deadline: mode === 'probe' ? now + budget : c.deadline,
    }
    const request: CalendarRequest =
      mode === 'lookup'
        ? { ...meta, mode, paramsHash: fingerprint(params) }
        : mode === 'probe'
          ? { ...meta, mode, params: time, paramsHash: fingerprint(time) }
          : { ...meta, mode, params: { ...params, title: params.title! }, paramsHash: fingerprint(params) }
    return {
      callId,
      mode,
      recovered,
      run: async (signal) => {
        try {
          return await this.device.calendar(request, signal)
        } catch {
          return { code: mode === 'probe' ? 'DEVICE_OFFLINE' : 'UNKNOWN' }
        }
      },
    }
  }
  async settle(scope: Scope, job: CalendarJob, outcome: CalendarResult) {
    const c = await this.ledger.get(scope, job.callId)
    if (!c) return null
    const expected = { probe: 'preparing', create: 'dispatching', lookup: 'reconciling' }
    if (c.phase !== expected[job.mode]) {
      if (write(c)) await this.ledger.audit(c, 'write.duplicate', 'LATE_OR_REPEATED')
      return null
    }
    if (job.mode === 'probe') {
      if (!(await this.current(c))) return this.cancel(scope, 'STALE_REVISION')
      if (outcome.code !== 'FREE')
        return this.failed(
          c,
          isCalendarAccessError(outcome.code) ||
            ['DEVICE_OFFLINE', 'DEVICE_UPDATE_REQUIRED', 'PRECONDITION_CHANGED', 'PERMISSION_DENIED'].includes(
              outcome.code,
            )
            ? outcome.code
            : 'INVALID_OUTPUT',
        )
      const { start } = outcome,
        end = start + c.params.end - c.params.start
      if (
        !Number.isSafeInteger(start) ||
        start % 60000 ||
        start < c.params.start ||
        end > c.params.until ||
        start <= this.now()
      )
        return this.failed(c, 'PRECONDITION_CHANGED')
      const params = { ...c.params, start, end, until: end }
      await this.access.localData(scope, c.policyRevision)
      if (!write(c)) {
        const done = await this.ledger.move(
          c,
          { phase: 'succeeded', params, sentAt: c.createdAt, finishedAt: this.now(), code: 'OK' },
          'tool.succeeded',
          'OK',
        )
        return { ...view(done), answer: summary(done) }
      }
      return view(
        await this.ledger.move(
          c,
          {
            phase: 'prepared',
            revision: c.revision + 1,
            params,
            expiresAt: Math.min(this.now() + ttl, start - (params.reminder ?? 0) * 60000),
          },
          'write.prepared',
          'AWAIT_CONFIRMATION',
        ),
      )
    }
    const finished = await this.complete(c, outcome)
    return job.mode === 'lookup' && finished.phase !== 'reconciling' ? { ...finished, reconciled: true } : finished
  }
  private async failed(c: CalendarCall, code: string, manual = false) {
    return view(
      await this.ledger.move(
        c,
        { phase: 'failed', code, finishedAt: this.now() },
        !write(c) ? 'tool.failed' : c.phase === 'reconciling' ? 'write.reconciled' : 'write.failed',
        manual ? 'MANUAL_NOT_EXECUTED' : code,
      ),
    )
  }
  private async succeeded(c: CalendarCall, receiptId?: string, manual = false): Promise<CalendarUpdate> {
    const lookup = c.phase === 'reconciling'
    const done = await this.ledger.move(
      c,
      {
        phase: 'succeeded',
        ...(receiptId ? { receiptId } : {}),
        finishedAt: this.now(),
        code: manual ? 'MANUAL_SUCCEEDED' : 'OK',
      },
      lookup ? 'write.reconciled' : 'write.succeeded',
      manual ? 'MANUAL_SUCCEEDED' : 'RECEIPT',
    )
    return { ...view(done), answer: (manual ? '根据你的人工核对，' : '') + summary(done) }
  }
  private async complete(c: CalendarCall, result: CalendarResult): Promise<CalendarUpdate> {
    const lookup = c.phase === 'reconciling'
    if (
      result.code === 'OK' &&
      typeof result.receiptId === 'string' &&
      /^[a-zA-Z0-9_.:-]{1,128}$/.test(result.receiptId)
    )
      return this.succeeded(c, result.receiptId)
    if (result.code === 'NOT_EXECUTED' || (lookup && result.code === 'MISSING' && this.now() > c.deadline + skew))
      return this.failed(c, 'NOT_EXECUTED')
    if (
      result.code === 'PRECONDITION_CHANGED' ||
      result.code === 'DEADLINE_PASSED' ||
      (!lookup &&
        (isCalendarAccessError(result.code) ||
          ['PERMISSION_DENIED', 'DEVICE_OFFLINE', 'DEVICE_UPDATE_REQUIRED'].includes(result.code)))
    )
      return this.failed(c, result.code)
    return view(lookup ? c : await this.ledger.move(c, { phase: 'reconciling' }, 'write.unknown', 'NO_RECEIPT'))
  }
}
