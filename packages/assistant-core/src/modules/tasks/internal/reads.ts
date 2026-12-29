import type { Database } from '../../../platform/db.js'
import type { Clock } from '../../../platform/clock.js'
import type { Migration } from '../../../platform/migrate.js'
import type { ReadCall, ReadLedger, ReadDetail, ReadOutcome, ReadResult, ReadSpec, Scope } from '../contract/index.js'
import { policyFor, retryDelay } from './retry.js'
import { loadTask, inScope } from './store.js'
export const readMigrations: Migration[] = [
  {
    id: 'tasks/002_reads',
    statements: [
      `CREATE TABLE task_reads (
 seq bigserial PRIMARY KEY,call_id text UNIQUE NOT NULL,task_id text NOT NULL REFERENCES tasks(task_id),
 conversation_id text NOT NULL, step_id text UNIQUE NOT NULL, message_seq int NOT NULL,
 spec jsonb NOT NULL,policy jsonb NOT NULL,state text NOT NULL CHECK(state IN ('ready','running','done')),attempt int NOT NULL DEFAULT 0,
 due timestamptz NOT NULL DEFAULT now(), code text, result jsonb)`,
      "CREATE UNIQUE INDEX pending_read ON task_reads(conversation_id) WHERE state<>'done'",
      'CREATE INDEX task_read_results ON task_reads(task_id,message_seq)',
      `CREATE TABLE task_read_attempts(call_id text NOT NULL REFERENCES task_reads(call_id),attempt int NOT NULL,
 started_at timestamptz NOT NULL, ended_at timestamptz,code text, phase text,PRIMARY KEY(call_id,attempt))`,
    ],
  },
  {
    id: 'tasks/004_parallel_reads',
    statements: [
      'ALTER TABLE task_reads ADD COLUMN slot smallint NOT NULL DEFAULT 0 CHECK (slot BETWEEN 0 AND 127)',
      'ALTER TABLE task_reads DROP CONSTRAINT task_reads_step_id_key, ADD UNIQUE(step_id,slot)',
      'DROP INDEX pending_read',
      "CREATE UNIQUE INDEX pending_read ON task_reads(conversation_id,slot) WHERE state<>'done'",
    ],
  },
]
export class Reads implements ReadLedger {
  constructor(
    private db: Database,
    private clock: Clock,
    private config: unknown,
  ) {
    policyFor(config, 'main', '')
  }
  private sql() {
    return this.db.requireTransaction('tasks.reads')
  }
  async register(input: ReadSpec): Promise<ReadCall> {
    const policy = policyFor(this.config, input.scope.assistantId, input.toolId)
    // A single confirmation covers a single external dispatch, including after process recovery.
    if (input.binding || input.localTool === 'codex' || input.localTool === 'https' || input.toolId === 'files.write')
      policy.maxRetries = 0
    await this.sql().query(
      `INSERT INTO task_reads(call_id,task_id,conversation_id,step_id,message_seq,spec,policy,state,due,slot)
 VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8,$9)`,
      [
        input.callId,
        input.taskId,
        input.scope.conversationId,
        input.stepId,
        input.seq,
        JSON.stringify(input),
        JSON.stringify(policy),
        this.clock.now(),
        input.slot ?? 0,
      ],
    )
    return { ...input, attempt: 0, state: 'ready', policy, due: 0 }
  }
  async pending(scope: Scope, callId?: string) {
    return (await this.pendingAll(scope, callId))[0] ?? null
  }
  async pendingAll(scope: Scope, callId?: string) {
    const rows = (
      await this.sql().query<{
        spec: ReadSpec
        policy: ReadCall['policy']
        state: ReadCall['state']
        attempt: number
        due: Date
      }>(
        `SELECT spec,policy,state,attempt,due FROM task_reads WHERE conversation_id=$1 AND state<>'done'
 AND spec->'scope'->>'userId'=$2 AND spec->'scope'->>'assistantId'=$3
 AND ($4::text IS NULL OR call_id=$4) ORDER BY seq FOR UPDATE`,
        [scope.conversationId, scope.userId, scope.assistantId, callId ?? null],
      )
    ).rows
    return rows.map((row) => ({
      ...row.spec,
      state: row.state,
      attempt: row.attempt,
      policy: row.policy,
      due: new Date(row.due).getTime(),
    }))
  }
  async advance(call: ReadCall, revision: number, policyRevision: number) {
    const result = await this.sql().query(
      `UPDATE task_reads SET spec=spec || $2::jsonb WHERE call_id=$1 AND state='ready' AND attempt=$3 AND spec->>'revision'=$4`,
      [call.callId, JSON.stringify({ revision, policyRevision }), call.attempt, String(call.revision)],
    )
    if (result.affectedRows !== 1) throw Error('STALE_ATTEMPT')
  }
  async claim(call: ReadCall): Promise<ReadCall> {
    const sql = this.sql()
    const t = await loadTask(sql, call.taskId, true)
    if (
      !t ||
      !inScope(t, call.scope) ||
      t.revision !== call.revision ||
      t.status !== 'running' ||
      (!t.skill && !call.sessionFile) ||
      (t.skill?.id ?? '') !== call.skillId ||
      (t.skill?.version ?? '') !== call.version
    )
      throw Error('STALE_REVISION')
    const attempt = call.attempt + 1
    const r = await sql.query(
      "UPDATE task_reads SET state='running',attempt=$2 WHERE call_id=$1 AND state='ready' AND attempt=$3 AND due<=$4",
      [call.callId, attempt, call.attempt, this.clock.now()],
    )
    if (r.affectedRows !== 1) throw Error('STALE_ATTEMPT')
    await sql.query('INSERT INTO task_read_attempts(call_id,attempt,started_at) VALUES($1,$2,$3)', [
      call.callId,
      attempt,
      this.clock.now(),
    ])
    return { ...call, attempt, state: 'running' }
  }
  async settle(call: ReadCall, outcome: ReadOutcome) {
    const sql = this.sql()
    const { code, phase, data } = outcome
    const delay = call.state === 'running' ? retryDelay(call.policy, call.attempt, code, outcome.retryAfterMs) : null
    const now = this.clock.now()
    const r = await sql.query(
      `UPDATE task_reads SET state=$4,code=$5,result=$6,due=$7,
         spec=CASE WHEN $4='done' THEN spec-'writePlan' ELSE spec END WHERE call_id=$1 AND state=$2 AND attempt=$3 AND state<>'done'`,
      [
        call.callId,
        call.state,
        call.attempt,
        delay === null ? 'done' : 'ready',
        code,
        data ? JSON.stringify(data) : null,
        new Date(now.getTime() + (delay ?? 0)),
      ],
    )
    if (r.affectedRows !== 1) throw Error('STALE_ATTEMPT')
    if (call.state === 'running') {
      const a = await sql.query(
        'UPDATE task_read_attempts SET code=$3,phase=$4,ended_at=$5 WHERE call_id=$1 AND attempt=$2 AND ended_at IS NULL',
        [call.callId, call.attempt, code, phase ?? null, now],
      )
      if (a.affectedRows !== 1) throw Error('STALE_ATTEMPT')
    }
    return { delay }
  }
  async redact(scope: Scope, taskId: string) {
    await this.sql().query(
      `UPDATE task_reads SET result=result-'sealed',
       spec=CASE WHEN spec ? 'localTool' THEN spec || '{"params":{}}'::jsonb ELSE spec END
       WHERE task_id=$1 AND conversation_id=$2
       AND spec->'scope'->>'userId'=$3 AND spec->'scope'->>'assistantId'=$4
       AND (result ? 'sealed' OR spec ? 'localTool')`,
      [taskId, scope.conversationId, scope.userId, scope.assistantId],
    )
  }
  // Keep filenames out of the event and audit logs. A single scoped projection
  // avoids loading every tool detail (or any file contents) to render the trace.
  async fileReceipts(scope: Scope) {
    const { rows } = await this.sql().query<{ callId: string; path: string; bytes: number }>(
      `SELECT call_id AS "callId", spec->'params'->>'relativePath' AS path, result->'bytes' AS bytes
       FROM task_reads WHERE conversation_id=$1 AND spec->'scope'->>'userId'=$2 AND spec->'scope'->>'assistantId'=$3
       AND state='done' AND code='OK' AND NOT (spec ? 'localTool')
       AND spec->>'toolId' IN ('reports.read','files.read','files.write')
       AND jsonb_typeof(spec->'params'->'relativePath')='string' AND jsonb_typeof(result->'bytes')='number'
       ORDER BY seq`,
      [scope.conversationId, scope.userId, scope.assistantId],
    )
    return rows.flatMap(({ callId, path, bytes }) => {
      const name = path.split('/').at(-1)
      return name && Number.isSafeInteger(bytes) && bytes >= 0 ? [{ callId, name, bytes }] : []
    })
  }
  async detail(scope: Scope, callId: string): Promise<ReadDetail | null> {
    const sql = this.sql()
    const row = (
      await sql.query<Omit<ReadDetail, 'attempts'>>(
        `SELECT spec, policy, state, code, result FROM task_reads
       WHERE call_id=$1 AND conversation_id=$2 AND spec->'scope'->>'userId'=$3 AND spec->'scope'->>'assistantId'=$4`,
        [callId, scope.conversationId, scope.userId, scope.assistantId],
      )
    ).rows[0]
    if (!row) return null
    const attempts = await sql.query<Omit<ReadDetail['attempts'][number], 'startedAt'> & { started: Date }>(
      `SELECT attempt, started_at AS started, code, phase,
       CASE WHEN ended_at IS NOT NULL THEN greatest(0,round(extract(epoch FROM ended_at-started_at)*1000))::float8 END AS "durationMs"
       FROM task_read_attempts WHERE call_id=$1 ORDER BY attempt`,
      [callId],
    )
    return { ...row, attempts: attempts.rows.map(({ started, ...a }) => ({ ...a, startedAt: started.toISOString() })) }
  }
  async results(scope: Scope, taskId: string, seq: number): Promise<ReadResult[]> {
    const rows = await this.db.sql().query<{ spec: ReadSpec; attempt: number; result: Record<string, unknown> }>(
      `SELECT spec,attempt,result FROM task_reads WHERE task_id=$1 AND conversation_id=$2 AND message_seq=$3
 AND spec->'scope'->>'userId'=$4 AND spec->'scope'->>'assistantId'=$5 AND state='done' AND code='OK' ORDER BY seq`,
      [taskId, scope.conversationId, seq, scope.userId, scope.assistantId],
    )
    return rows.rows.map((r) => ({ ...r.spec, attempt: r.attempt, data: r.result }))
  }
}
