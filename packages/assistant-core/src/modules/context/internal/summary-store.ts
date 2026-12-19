import type { Clock } from '../../../platform/clock.js'
import type { Database } from '../../../platform/db.js'
import type { Scope } from '../../../platform/scope.js'
import type { Summary } from './summary.js'

export type SummaryRow = {
  revision: number
  through_message_seq: number
  history_revision: number
  policy_revision: number
  profile_id: string
  summary: Summary
}

const SCOPE = 'conversation_id = $1 AND user_id = $2 AND assistant_id = $3'
const scopeParams = (s: Scope) => [s.conversationId, s.userId, s.assistantId]

export async function latestSummary(db: Database, scope: Scope): Promise<SummaryRow | undefined> {
  const r = await db.sql().query<SummaryRow>(
    `SELECT revision, through_message_seq, history_revision, policy_revision, profile_id, summary
       FROM context_summaries WHERE ${SCOPE} AND invalidated_at IS NULL
      ORDER BY revision DESC LIMIT 1`,
    scopeParams(scope),
  )
  return r.rows[0]
}

export async function maxRevision(db: Database, scope: Scope): Promise<number> {
  const r = await db
    .sql()
    .query<{ r: number }>(
      'SELECT coalesce(max(revision), 0)::int AS r FROM context_summaries WHERE conversation_id = $1',
      [scope.conversationId],
    )
  return r.rows[0]!.r
}

export type NewSummary = Omit<SummaryRow, 'revision'>

/**
 * 独立短事务。只有当前最大修订号仍是 expectedMax 时才写入，否则返回 null，
 * 表示另一次压缩已先提交，本次结果丢弃。
 */
export async function saveSummary(
  db: Database,
  clock: Clock,
  scope: Scope,
  expectedMax: number,
  row: NewSummary,
): Promise<number | null> {
  return saveSummaries(db, clock, scope, expectedMax, [row])
}

// 全部候选生成并通过校验后才一起落库。保留中间版本用于复核下一批请求的输入。
export async function saveSummaries(db: Database, clock: Clock, scope: Scope, expectedMax: number, rows: NewSummary[]) {
  try {
    return await db.transaction(async () => {
      const sql = db.sql()
      const current = await sql.query<{ r: number }>(
        'SELECT coalesce(max(revision), 0)::int AS r FROM context_summaries WHERE conversation_id = $1',
        [scope.conversationId],
      )
      if (current.rows[0]!.r !== expectedMax) return null
      let revision = expectedMax
      for (const row of rows) {
        revision++
        const result = await sql.query(
          `INSERT INTO context_summaries (conversation_id, revision, user_id, assistant_id, through_message_seq,
           history_revision, policy_revision, profile_id, summary, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
          [
            scope.conversationId,
            revision,
            scope.userId,
            scope.assistantId,
            row.through_message_seq,
            row.history_revision,
            row.policy_revision,
            row.profile_id,
            JSON.stringify(row.summary),
            clock.now(),
          ],
        )
        if (result.affectedRows !== 1) throw Error('SUMMARY_NOT_SAVED')
      }
      return revision
    })
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return null
    throw error
  }
}

export async function invalidateAll(db: Database, clock: Clock, scope: Scope, reason: string): Promise<void> {
  await db.transaction(async () => {
    await db.sql().query(
      `UPDATE context_summaries SET invalidated_at = $4, invalid_reason = $5
        WHERE ${SCOPE} AND invalidated_at IS NULL`,
      [...scopeParams(scope), clock.now(), reason],
    )
  })
}
