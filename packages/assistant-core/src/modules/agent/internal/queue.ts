import type { StepBudget, Submission } from '@aria/contracts'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import type { Scope } from '../../../platform/scope.js'

export const agentMigrations: Migration[] = [
  {
    id: 'agent/001_queue',
    statements: [
      `CREATE TABLE agent_queue (
      conversation_id text PRIMARY KEY, user_id text NOT NULL, assistant_id text NOT NULL,
      task_id text, pending_seq integer, through_seq integer DEFAULT 0 NOT NULL,
      compact boolean DEFAULT false NOT NULL, forced_skill text, epoch int DEFAULT 0 NOT NULL,
      step_id text, lease text, expires_at timestamptz
    )`,
      `CREATE TABLE agent_submissions (
      conversation_id text NOT NULL, id text NOT NULL, digest text NOT NULL, result jsonb NOT NULL,
      PRIMARY KEY(conversation_id,id)
    )`,
    ],
  },
  {
    id: 'agent/002_steps',
    statements: ['ALTER TABLE agent_queue ADD COLUMN steps int NOT NULL DEFAULT 0'],
  },
  {
    id: 'agent/003_recipient',
    statements: ['ALTER TABLE agent_queue ADD COLUMN recipient text'],
  },
  { id: 'agent/004_retry', statements: ['ALTER TABLE agent_queue ADD COLUMN retry_seq integer'] },
  {
    id: 'agent/005_waits',
    statements: [
      'ALTER TABLE agent_queue ADD COLUMN permission jsonb, ADD COLUMN offline boolean NOT NULL DEFAULT false',
    ],
  },
  { id: 'agent/006_report_choices', statements: ['ALTER TABLE agent_queue ADD COLUMN search_call jsonb'] },
  { id: 'agent/007_effort', statements: ['ALTER TABLE agent_queue ADD COLUMN reasoning_effort text'] },
  { id: 'agent/008_device_call', statements: ['ALTER TABLE agent_queue ADD COLUMN device_call jsonb'] },
  {
    id: 'agent/009_step_budget',
    statements: ['ALTER TABLE agent_queue ADD COLUMN step_limit int, ADD COLUMN step_pause jsonb'],
  },
  { id: 'agent/010_project_mode', statements: ['ALTER TABLE agent_queue ADD COLUMN project_mode text'] },
  { id: 'agent/011_project_mode_seq', statements: ['ALTER TABLE agent_queue ADD COLUMN project_mode_seq int'] },
  { id: 'agent/012_control', statements: ['ALTER TABLE agent_queue ADD COLUMN control jsonb'] },
]

export type State = {
  project_mode_seq: number | null
  project_mode: import('@aria/contracts').ProjectMode | null
  device_call: { callId: string; tool: string; turn: string; stepId: string; closed?: boolean } | null
  reasoning_effort: import('@aria/contracts').ReasoningEffort | null
  // 未指定 mode 表示手动选择。自动选读只持久化编号，路径仍在 Tools 的加密回执内。
  search_call: {
    callId: string
    policyRevision: number
    mode?: 'select' | 'read'
    remaining?: number[]
    more?: boolean
  } | null
  permission: import('@aria/contracts').PermissionCard | null
  offline: boolean
  task_id: string | null
  pending_seq: number | null
  retry_seq: number | null
  through_seq: number
  compact: boolean
  forced_skill: string | null
  steps: number
  step_limit: number | null
  step_pause: Required<StepBudget> | null
  epoch: number
  step_id: string | null
  lease: string | null
  recipient: string | null
}

// 此处只保存调度游标、租约及请求去重记录。任务状态和原文分别由 Tasks 和 Conversations 提供。
export class Queue {
  constructor(private db: Database) {}
  private sql() {
    return this.db.requireTransaction('agent.queue')
  }
  async init(scope: Scope) {
    await this.sql().query('INSERT INTO agent_queue(conversation_id,user_id,assistant_id) VALUES($1,$2,$3)', [
      scope.conversationId,
      scope.userId,
      scope.assistantId,
    ])
  }
  async attention(owner: Pick<Scope, 'userId' | 'assistantId'>) {
    return (
      await this.db.sql().query<{ id: string; kind: import('@aria/contracts').ConversationAttention }>(
        `
      SELECT conversation_id AS id, CASE
        WHEN permission->>'shellRequest'='true' THEN 'shell'
        WHEN permission->>'toolId'='files.write' THEN 'write'
        WHEN permission IS NOT NULL THEN 'permission'
        WHEN offline THEN 'device'
        WHEN step_pause IS NOT NULL OR (pending_seq IS NOT NULL AND control->>'taskId'=task_id AND control->>'paused'<>'') THEN 'paused'
        WHEN retry_seq IS NOT NULL THEN 'retry'
        ELSE 'files' END AS kind
      FROM agent_queue WHERE user_id=$1 AND assistant_id=$2 AND task_id IS NOT NULL AND
      (permission IS NOT NULL OR offline OR step_pause IS NOT NULL OR retry_seq IS NOT NULL OR (pending_seq IS NOT NULL AND control->>'taskId'=task_id AND control->>'paused'<>'') OR
      (search_call IS NOT NULL AND NOT (search_call ? 'mode')))`,
        [owner.userId, owner.assistantId],
      )
    ).rows
  }
  async deviceScopes() {
    return (
      await this.db
        .sql()
        .query<Scope>(
          `SELECT user_id AS "userId",assistant_id AS "assistantId",conversation_id AS "conversationId" FROM agent_queue WHERE conversation_id LIKE 'codex:%' AND device_call IS NOT NULL AND NOT (device_call ? 'closed')`,
        )
    ).rows
  }
  async lock(scope: Scope) {
    const r = await this.sql().query<State>(
      `SELECT * FROM agent_queue WHERE conversation_id=$1 AND user_id=$2
      AND assistant_id=$3 FOR UPDATE`,
      [scope.conversationId, scope.userId, scope.assistantId],
    )
    if (!r.rows[0]) throw new Error('NOT_FOUND')
    return r.rows[0]
  }
  async save(scope: Scope, s: State) {
    await this.sql().query(
      `UPDATE agent_queue SET control=CASE WHEN task_id IS DISTINCT FROM $2 THEN NULL ELSE control END, task_id=$2,pending_seq=$3,through_seq=$4,
      compact=$5,forced_skill=$6,epoch=$7,step_id=$8,steps=$9,recipient=$10,retry_seq=$11,permission=$12,offline=$13,search_call=$14,reasoning_effort=$15,device_call=$16,step_limit=$17,step_pause=$18,project_mode=$19,project_mode_seq=$20 WHERE conversation_id=$1`,
      [
        scope.conversationId,
        s.task_id,
        s.pending_seq,
        s.through_seq,
        s.compact,
        s.forced_skill,
        s.epoch,
        s.step_id,
        s.steps,
        s.recipient,
        s.retry_seq,
        s.permission ? JSON.stringify(s.permission) : null,
        s.offline,
        s.search_call ? JSON.stringify(s.search_call) : null,
        s.reasoning_effort,
        s.device_call ? JSON.stringify(s.device_call) : null,
        s.step_limit,
        s.step_pause ? JSON.stringify(s.step_pause) : null,
        s.project_mode,
        s.project_mode_seq,
      ],
    )
  }
  async remove(scope: Scope) {
    const sql = this.sql()
    const deleted = await sql.query(
      'DELETE FROM agent_queue WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
      [scope.conversationId, scope.userId, scope.assistantId],
    )
    if (deleted.affectedRows !== 1) throw Error('NOT_FOUND')
    await sql.query('DELETE FROM agent_submissions WHERE conversation_id=$1', [scope.conversationId])
  }
  async prior(scope: Scope, id: string, digest: string) {
    const r = await this.sql().query<{ digest: string; result: Submission }>(
      'SELECT digest,result FROM agent_submissions WHERE conversation_id=$1 AND id=$2',
      [scope.conversationId, id],
    )
    if (r.rows[0] && r.rows[0].digest !== digest) throw new Error('ID_REUSED')
    return r.rows[0]?.result
  }
  async remember(scope: Scope, id: string, digest: string, result: Submission) {
    await this.sql().query('INSERT INTO agent_submissions VALUES ($1,$2,$3,$4::jsonb)', [
      scope.conversationId,
      id,
      digest,
      JSON.stringify(result),
    ])
  }
  async reassign(scope: Scope, seq: number, taskId: string) {
    await this.sql().query(
      `UPDATE agent_submissions SET result=jsonb_set(result,'{taskId}',to_jsonb($3::text))
      WHERE conversation_id=$1 AND result->>'messageSeq'=$2`,
      [scope.conversationId, String(seq), taskId],
    )
  }
  async waiting(revision: number) {
    return (
      await this.db.sql().query<Scope>(
        `SELECT conversation_id AS "conversationId",user_id AS "userId",assistant_id AS "assistantId" FROM agent_queue WHERE permission IS NOT NULL
           OR (search_call IS NOT NULL AND (search_call->>'policyRevision')::int<>$1)`,
        [revision],
      )
    ).rows
  }
  async runs(owner: Pick<Scope, 'userId' | 'assistantId'>) {
    const rows = await this.db.sql().query<{
      conversationId: string
      taskId: string
      control: import('@aria/contracts').RunItem | null
      active: boolean
    }>(
      `SELECT conversation_id AS "conversationId", task_id AS "taskId", control,
          lease IS NOT NULL AND expires_at>now() AS active
         FROM agent_queue WHERE user_id=$1 AND assistant_id=$2 AND task_id IS NOT NULL
          AND (pending_seq IS NOT NULL OR step_id IS NOT NULL OR permission IS NOT NULL OR step_pause IS NOT NULL OR retry_seq IS NOT NULL)
          AND conversation_id NOT LIKE 'codex:%'
         ORDER BY coalesce((control->>'priority')::int,0) DESC,conversation_id`,
      [owner.userId, owner.assistantId],
    )
    return rows.rows
  }
  async priority(scope: Scope) {
    return (
      (
        await this.db
          .sql()
          .query<{ priority: number }>(
            "SELECT (control->>'priority')::int AS priority FROM agent_queue WHERE conversation_id=$1 AND control->>'taskId'=task_id",
            [scope.conversationId],
          )
      ).rows[0]?.priority ?? 0
    )
  }
  async control(scope: Scope, task: string) {
    const row = (
      await this.sql().query<{ control: import('@aria/contracts').RunItem | null }>(
        'SELECT control FROM agent_queue WHERE conversation_id=$1 AND task_id=$2',
        [scope.conversationId, task],
      )
    ).rows[0]
    return row?.control?.taskId === task ? row.control : null
  }
  async setControl(scope: Scope, task: string, value: unknown) {
    await this.sql().query('UPDATE agent_queue SET control=$3 WHERE conversation_id=$1 AND task_id=$2', [
      scope.conversationId,
      task,
      JSON.stringify(value),
    ])
  }
  async due() {
    const r = await this.db.sql()
      .query<Scope>(`SELECT conversation_id AS "conversationId",user_id AS "userId",assistant_id AS "assistantId"
      FROM agent_queue WHERE (pending_seq IS NOT NULL OR compact) AND (lease IS NULL OR expires_at < now())
      AND (step_id IS NOT NULL OR control IS NULL OR control->>'taskId' IS DISTINCT FROM task_id OR coalesce(control->>'paused','')='')
      ORDER BY coalesce((control->>'priority')::int,0) DESC`)
    return r.rows
  }
  async claim(scope: Scope, token: string) {
    const r = await this.db.sql().query(
      `UPDATE agent_queue SET lease=$2,expires_at=now()+interval '30 seconds'
      WHERE conversation_id=$1 AND (lease IS NULL OR expires_at < now()) AND (pending_seq IS NOT NULL OR compact)`,
      [scope.conversationId, token],
    )
    return r.affectedRows === 1
  }
  async renew(scope: Scope, token: string) {
    const r = await this.db.sql().query(
      `UPDATE agent_queue SET expires_at=now()+interval '30 seconds'
      WHERE conversation_id=$1 AND lease=$2 AND expires_at>now()`,
      [scope.conversationId, token],
    )
    return r.affectedRows === 1
  }
  async release(scope: Scope, token: string) {
    await this.db
      .sql()
      .query('UPDATE agent_queue SET lease=NULL, expires_at=NULL WHERE conversation_id=$1 AND lease=$2', [
        scope.conversationId,
        token,
      ])
  }
}
