import { fingerprint } from '../../../platform/hash.js'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import { protect, unprotect } from '../../../platform/sealed.js'
import type { AuditWriter } from '../../audit/contract/index.js'
import type { CalendarLedger, CalendarCall, CalendarAudit, Scope } from '../contract/index.js'
import { loadTask, inScope } from './store.js'

export const calendarMigrations: Migration[] = [
  {
    id: 'tasks/003_calendar',
    statements: [
      'CREATE TABLE task_calendar(call_id text PRIMARY KEY,task_id text NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,conversation_id text NOT NULL, user_id text NOT NULL,assistant_id text NOT NULL,phase text NOT NULL, payload jsonb NOT NULL)',
      "CREATE UNIQUE INDEX calendar_pending ON task_calendar(conversation_id) WHERE phase NOT IN ('succeeded','failed','cancelled')",
    ],
  },
]
const transitions: Record<CalendarCall['phase'], CalendarCall['phase'][]> = {
  permission: ['preparing', 'cancelled'],
  preparing: ['prepared', 'succeeded', 'failed', 'cancelled'],
  prepared: ['confirmed', 'cancelled'],
  confirmed: ['dispatching', 'cancelled'],
  dispatching: ['reconciling', 'succeeded', 'failed'],
  reconciling: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
  cancelled: [],
}
export class CalendarStore implements CalendarLedger {
  constructor(
    private db: Database,
    private key: Buffer | undefined,
    private writer: AuditWriter,
  ) {}
  private encode(call: CalendarCall) {
    if (!this.key) throw Error('INVALID_RECEIPT_KEY')
    return JSON.stringify(protect(this.key, 'calendar:' + call.callId, JSON.stringify(call)))
  }
  async get(scope: Scope, callId?: string) {
    const rows = await this.db
      .sql()
      .query<{ call_id: string; phase: string; payload: Record<string, unknown> }>(
        'SELECT call_id,phase,payload FROM task_calendar WHERE user_id=$1 AND assistant_id=$2 AND conversation_id=$3 AND ' +
          (callId ? 'call_id=$4' : "phase NOT IN ('succeeded','failed','cancelled')") +
          (this.db.inTransaction ? ' FOR UPDATE' : ''),
        [scope.userId, scope.assistantId, scope.conversationId, ...(callId ? [callId] : [])],
      )
    const row = rows.rows[0]
    if (!row) return null
    if (!this.key) throw Error('INVALID_RECEIPT_KEY')
    const call = JSON.parse(unprotect(this.key, 'calendar:' + row.call_id, row.payload)) as CalendarCall
    if (
      call.phase !== row.phase ||
      call.callId !== row.call_id ||
      call.scope.userId !== scope.userId ||
      call.scope.assistantId !== scope.assistantId ||
      call.scope.conversationId !== scope.conversationId
    )
      throw Error('RECEIPT_UNAVAILABLE')
    return call
  }
  async outstanding(kind: 'confirmation' | 'reconciliation') {
    const phases = kind === 'confirmation' ? ['prepared', 'confirmed'] : ['reconciling']
    return (
      await this.db
        .sql()
        .query<Scope>(
          'SELECT user_id AS "userId",assistant_id AS "assistantId",conversation_id AS "conversationId" FROM task_calendar WHERE phase=ANY($1::text[])',
          [phases],
        )
    ).rows
  }
  async insert(call: CalendarCall) {
    const sql = this.db.requireTransaction('calendar.insert')
    const t = await loadTask(sql, call.taskId, true)
    if (
      !t ||
      !inScope(t, call.scope) ||
      t.status !== 'running' ||
      t.revision !== call.revision ||
      t.skill?.id !== (call.skillId ?? 'calendar.schedule') ||
      t.skill.version !== (call.skillVersion ?? call.version)
    )
      throw Error('STALE_REVISION')
    await sql.query('INSERT INTO task_calendar VALUES($1,$2,$3,$4,$5,$6,$7)', [
      call.callId,
      call.taskId,
      call.scope.conversationId,
      call.scope.userId,
      call.scope.assistantId,
      call.phase,
      this.encode(call),
    ])
  }
  async move(call: CalendarCall, changes: Parameters<CalendarLedger['move']>[1], event: CalendarAudit, reason: string) {
    const next = { ...call, ...changes }
    if (!transitions[call.phase].includes(next.phase) || (changes.params && call.phase !== 'preparing'))
      throw Error('STALE_REVISION')
    const result = await this.db
      .requireTransaction('calendar.move')
      .query('UPDATE task_calendar SET phase=$1,payload=$2 WHERE call_id=$3 AND task_id=$4 AND phase=$5', [
        next.phase,
        this.encode(next),
        call.callId,
        call.taskId,
        call.phase,
      ])
    if (result.affectedRows !== 1) throw Error('STALE_REVISION')
    await this.audit(next, event, reason)
    return next
  }
  audit(call: CalendarCall, event: CalendarAudit, code: string) {
    const { scope, callId, taskId, tool, version, policyRevision } = call
    return this.writer.append({
      scope,
      taskId,
      callId,
      toolId: tool,
      version,
      attempt: call.sentAt ? 1 : 0,
      policyRevision,
      event,
      code,
      evidence: {
        permissionsEnabled: call.permissionsEnabled,
        deviceId: call.deviceId,
        calendarId: call.calendarId,
        revision: call.revision,
        ...(call.grantId ? { grantId: call.grantId } : {}),
        ...(call.confirmationRef ? { confirmationRef: call.confirmationRef } : {}),
        ...(call.receiptId ? { receiptRef: fingerprint([callId, call.receiptId]) } : {}),
        ...(call.sentAt && call.finishedAt ? { durationMs: Math.max(0, call.finishedAt - call.sentAt) } : {}),
      },
    })
  }
}
