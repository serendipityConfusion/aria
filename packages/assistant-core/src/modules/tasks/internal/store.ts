import type { Sql } from '../../../platform/db.js'
import type {
  Fact, FactSource, FactValue, Scope, SkillRef, TaskMode, TaskOutcome, TaskSnapshot, TaskStatus,
} from '../contract/index.js'
import { missingFacts } from './facts.js'

export type TaskRow = {
  task_id: string
  user_id: string
  assistant_id: string
  conversation_id: string
  status: TaskStatus
  revision: number
  goal: string
  origin_message_seq: number
  mode: TaskMode
  skill: SkillRef | null
  pending_question: { text: string; fields: string[] } | null
  outcome: TaskOutcome | null
}

const COLUMNS = `task_id, user_id, assistant_id, conversation_id, status, revision, goal,
  origin_message_seq, mode, skill, pending_question, outcome`

export async function loadTask(sql: Sql, taskId: string, lock = false): Promise<TaskRow | undefined> {
  const r = await sql.query<TaskRow>(
    `SELECT ${COLUMNS} FROM tasks WHERE task_id = $1${lock ? ' FOR UPDATE' : ''}`, [taskId])
  return r.rows[0]
}

export async function loadActiveTask(sql: Sql, conversationId: string): Promise<TaskRow | undefined> {
  const r = await sql.query<TaskRow>(
    `SELECT ${COLUMNS} FROM tasks
      WHERE conversation_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')`, [conversationId])
  return r.rows[0]
}

export function inScope(row: TaskRow, scope: Scope): boolean {
  return row.user_id === scope.userId && row.assistant_id === scope.assistantId &&
    row.conversation_id === scope.conversationId
}

type FactRow = { field: string; value: FactValue; source: FactSource; original_text: string | null; revision: number }

export async function snapshotOf(sql: Sql, row: TaskRow): Promise<TaskSnapshot> {
  const r = await sql.query<FactRow>(
    `SELECT DISTINCT ON (field) field, value, source, original_text, revision
       FROM task_facts WHERE task_id = $1 ORDER BY field, revision DESC`, [row.task_id])
  const facts: Record<string, Fact> = {}
  for (const f of r.rows) {
    facts[f.field] = f.original_text === null
      ? { value: f.value, source: f.source, revision: f.revision }
      : { value: f.value, source: f.source, revision: f.revision, originalText: f.original_text }
  }
  return {
    taskId: row.task_id,
    scope: { userId: row.user_id, assistantId: row.assistant_id, conversationId: row.conversation_id },
    revision: row.revision,
    status: row.status,
    goal: row.goal,
    originMessageSeq: row.origin_message_seq,
    mode: row.mode,
    skill: row.skill ? { id: row.skill.id, version: row.skill.version } : null,
    facts,
    missingFacts: missingFacts(row.skill?.facts, new Set(Object.keys(facts))),
    pendingQuestion: row.pending_question,
    outcome: row.outcome,
  }
}

/** jsonb 参数统一先序列化，null 保持为 SQL NULL。 */
export const json = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value))
