import type { Clock, IdGenerator } from '../../../platform/clock.js'
import type { Database, Sql } from '../../../platform/db.js'
import { fingerprint } from '../../../platform/hash.js'
import { validQuestionOptions } from '../../../platform/question-options.js'
import type {
  ApplyResult, Scope, TaskAction, TaskErrorCode, TaskManager, TaskSnapshot, TaskStatus,
} from '../contract/index.js'
import { checkFacts } from './facts.js'
import { inScope, json, loadActiveTask, loadTask, snapshotOf, type TaskRow } from './store.js'

type OnTaskAction = Exclude<TaskAction, { kind: 'start' }>
type Change = Partial<Pick<TaskRow, 'status' | 'mode' | 'skill' | 'pending_question' | 'outcome'>>

const MAX_TEXT = 4000
const ACTIVE: readonly TaskStatus[] = ['running', 'waiting_input']
const text = (s: unknown, max = MAX_TEXT) => typeof s === 'string' && s.trim().length > 0 && s.length <= max
const id = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(s)
const seq = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const fail = (code: TaskErrorCode, detail?: string, snapshot?: TaskSnapshot): ApplyResult =>
  ({ ok: false, code, ...(detail ? { detail } : {}), ...(snapshot ? { snapshot } : {}) })

function validScope(s: Scope): boolean {
  return !!s && id(s.userId) && id(s.assistantId) && id(s.conversationId)
}

export class TaskService implements TaskManager {
  private readonly db: Database
  private readonly clock: Clock
  private readonly ids: IdGenerator

  constructor(db: Database, clock: Clock, ids: IdGenerator) {
    this.db = db
    this.clock = clock
    this.ids = ids
  }

  async apply(action: TaskAction): Promise<ApplyResult> {
    const sql = this.db.requireTransaction('TaskManager.apply')
    if (!action || !id(action.actionId) || !validScope(action.scope)) return fail('INVALID_ACTION', 'actionId or scope')
    const print = fingerprint(action)
    const prior = await sql.query<{ fingerprint: string; result: ApplyResult }>(
      'SELECT fingerprint, result FROM task_actions WHERE action_id = $1', [action.actionId])
    if (prior.rows[0]) {
      const { fingerprint: stored, result } = prior.rows[0]
      return stored === print && result.ok ? { ...result, replayed: true } : fail('ACTION_REUSED')
    }
    const result = action.kind === 'start' ? await this.start(sql, action) : await this.transition(sql, action)
    if (result.ok) {
      await sql.query(
        'INSERT INTO task_actions (action_id, task_id, kind, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [action.actionId, result.snapshot.taskId, action.kind, print, json(result), this.clock.now()])
    }
    return result
  }

  async removeConversation(scope: Scope) {
    const sql = this.db.requireTransaction('TaskManager.removeConversation')
    const params = [scope.conversationId, scope.userId, scope.assistantId]
    const owned = 'conversation_id=$1 AND user_id=$2 AND assistant_id=$3'
    await sql.query(`DELETE FROM task_read_attempts WHERE call_id IN (
      SELECT call_id FROM task_reads WHERE task_id IN (SELECT task_id FROM tasks WHERE ${owned}))`, params)
    await sql.query(`DELETE FROM task_reads WHERE task_id IN (SELECT task_id FROM tasks WHERE ${owned})`, params)
    // 动作和事实由任务表的外键级联清理。
    await sql.query(`DELETE FROM tasks WHERE ${owned}`, params)
  }

  async attention(owner: Pick<Scope, 'userId' | 'assistantId'>) {
    return (
      await this.db.sql().query<{ id: string; status: TaskStatus; phase: string | null }>(
        `
      SELECT DISTINCT ON (t.conversation_id) t.conversation_id AS id,t.status,c.phase FROM tasks t
      LEFT JOIN task_calendar c ON c.task_id=t.task_id AND c.phase IN ('prepared','reconciling')
      WHERE t.user_id=$1 AND t.assistant_id=$2 AND t.conversation_id NOT LIKE 'codex:%'
      ORDER BY t.conversation_id, t.origin_message_seq DESC`,
        [owner.userId, owner.assistantId],
      )
    ).rows
  }
  async current(scope: Scope): Promise<TaskSnapshot | null> {
    const sql = this.db.sql()
    const row = await loadActiveTask(sql, scope.conversationId)
    return row && inScope(row, scope) ? snapshotOf(sql, row) : null
  }

  async get(scope: Scope, taskId: string): Promise<TaskSnapshot | null> {
    const sql = this.db.sql()
    const row = await loadTask(sql, taskId)
    return row && inScope(row, scope) ? snapshotOf(sql, row) : null
  }

  private async start(sql: Sql, a: Extract<TaskAction, { kind: 'start' }>): Promise<ApplyResult> {
    if (!text(a.goal) || !seq(a.messageSeq)) return fail('INVALID_ACTION', 'goal or messageSeq')
    const active = await loadActiveTask(sql, a.scope.conversationId)
    if (active) return fail('ACTIVE_TASK_EXISTS', undefined, inScope(active, a.scope) ? await snapshotOf(sql, active) : undefined)
    const taskId = this.ids.next('task')
    const now = this.clock.now()
    await sql.query(
      `INSERT INTO tasks (task_id, user_id, assistant_id, conversation_id, status, revision, goal,
         origin_message_seq, mode, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'running', 1, $5, $6, 'unselected', $7, $7)`,
      [taskId, a.scope.userId, a.scope.assistantId, a.scope.conversationId, a.goal.trim(), a.messageSeq, now])
    return { ok: true, snapshot: await snapshotOf(sql, (await loadTask(sql, taskId))!), replayed: false }
  }

  private async transition(sql: Sql, a: OnTaskAction): Promise<ApplyResult> {
    if (!id(a.taskId) || !Number.isSafeInteger(a.expectedRevision)) return fail('INVALID_ACTION', 'taskId or revision')
    const row = await loadTask(sql, a.taskId, true)
    if (!row || !inScope(row, a.scope)) return fail('NOT_FOUND')
    if (row.revision !== a.expectedRevision) return fail('STALE_REVISION', undefined, await snapshotOf(sql, row))
    const next = row.revision + 1
    const allowed = (statuses: readonly TaskStatus[]) => statuses.includes(row.status)
    let change: Change
    switch (a.kind) {
      case 'select_skill': {
        if (!allowed(['running'])) return fail('INVALID_TRANSITION', row.status)
        if (a.skill && (!id(a.skill.id) || !text(a.skill.version, 64))) return fail('INVALID_ACTION', 'skill')
        change = a.skill ? { mode: 'skill', skill: a.skill } : { mode: 'general', skill: null }
        break
      }
      case 'supply_facts': {
        if (!allowed(ACTIVE)) return fail('INVALID_TRANSITION', row.status)
        const problem = Array.isArray(a.facts) ? checkFacts(row.skill?.facts, a.facts) : 'facts must be an array'
        if (problem) return fail('INVALID_FACT', problem)
        for (const f of a.facts) {
          await sql.query(
            `INSERT INTO task_facts (task_id, revision, field, value, source, original_text)
             VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
            [row.task_id, next, f.field, json(f.value), json(f.source), f.originalText ?? null])
        }
        change = {}
        break
      }
      case 'ask': {
        if (!allowed(['running'])) return fail('INVALID_TRANSITION', row.status)
        if (!text(a.question) || !Array.isArray(a.fields) || a.fields.some(f => typeof f !== 'string')) return fail('INVALID_ACTION', 'question')
        if (a.options !== undefined && !validQuestionOptions(a.options)) return fail('INVALID_ACTION', 'options')
        const specs = row.skill?.facts
        const unknown = specs ? a.fields.find(f => !specs.some(s => s.id === f)) : undefined
        if (unknown) return fail('INVALID_FACT', `undeclared field ${unknown}`)
        change = {
          status: 'waiting_input',
          pending_question: {
            text: a.question.trim(),
            fields: [...a.fields],
            ...(a.options && { options: [...a.options] }),
          },
        }
        break
      }
      case 'resume':
        if (!allowed(['waiting_input'])) return fail('INVALID_TRANSITION', row.status)
        change = { status: 'running', pending_question: null }
        break
      case 'complete':
        if (!allowed(['running'])) return fail('INVALID_TRANSITION', row.status)
        if (!seq(a.answerMessageSeq)) return fail('INVALID_ACTION', 'answerMessageSeq')
        change = { status: 'completed', outcome: { kind: 'answer', messageSeq: a.answerMessageSeq } }
        break
      case 'fail':
        if (!allowed(ACTIVE)) return fail('INVALID_TRANSITION', row.status)
        if (!id(a.code)) return fail('INVALID_ACTION', 'code')
        change = { status: 'failed', pending_question: null, outcome: { kind: 'failure', code: a.code } }
        break
      case 'cancel':
        if (!allowed(ACTIVE)) return fail('INVALID_TRANSITION', row.status)
        change = { status: 'cancelled', pending_question: null, outcome: { kind: 'cancelled' } }
        break
      default:
        return fail('INVALID_ACTION', 'unknown kind')
    }
    await this.update(sql, row, next, change)
    return { ok: true, snapshot: await snapshotOf(sql, (await loadTask(sql, row.task_id))!), replayed: false }
  }

  private async update(sql: Sql, row: TaskRow, next: number, change: Change): Promise<void> {
    const merged = { ...row, ...change }
    const r = await sql.query(
      `UPDATE tasks SET status = $1, mode = $2, skill = $3::jsonb, pending_question = $4::jsonb,
         outcome = $5::jsonb, revision = $6, updated_at = $7
       WHERE task_id = $8 AND revision = $9`,
      [merged.status, merged.mode, json(merged.skill), json(merged.pending_question), json(merged.outcome),
        next, this.clock.now(), row.task_id, row.revision])
    if (r.affectedRows !== 1) throw new Error('TASK_UPDATE_CONFLICT')
  }
}
