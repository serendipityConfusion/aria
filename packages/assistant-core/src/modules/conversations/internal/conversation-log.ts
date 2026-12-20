import type { Clock } from '../../../platform/clock.js'
import type { Database, Sql } from '../../../platform/db.js'
import { fingerprint } from '../../../platform/hash.js'
import { isId, isScope, type Scope } from '../../../platform/scope.js'
import {
  EVENT_TYPES,
  type AppendMessage, type AppendResult, type ConversationLog, type ConversationSnapshot, type CreateResult,
  type EventsResult, type EventType, type HistoryMessage, type HistoryReader, type HistoryResult, type ReadHistory,
  type RecordEvent, type RecordResult, type TimelineEvent,
} from '../contract/index.js'

export const MAX_MESSAGE_CHARS = 32_000
export const MAX_EVENT_BYTES = 16_384
export const MAX_EVENTS_PAGE = 500

type ConversationRow = {
  user_id: string
  assistant_id: string
  history_revision: number
  last_message_seq: number
  last_event_seq: number
}
type MessageRow = HistoryMessage & { created_at: Date }
type EventRow = {
  seq: number
  type: EventType
  task_id: string | null
  step_id: string | null
  data: Record<string, unknown>
  created_at: Date
}

const isPlainData = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

function toEvent(r: EventRow): TimelineEvent {
  return {
    seq: r.seq, type: r.type, time: r.created_at.toISOString(), data: r.data,
    ...(r.task_id ? { taskId: r.task_id } : {}),
    ...(r.step_id ? { stepId: r.step_id } : {}),
  }
}

export class ConversationService implements ConversationLog, HistoryReader {
  private readonly db: Database
  private readonly clock: Clock

  constructor(db: Database, clock: Clock) {
    this.db = db
    this.clock = clock
  }

  async list(owner: Pick<Scope,'userId'|'assistantId'>) {
    const result = await this.db.sql().query<import('@aria/contracts').ConversationItem>(`
      SELECT c.conversation_id AS "conversationId", COALESCE(c.custom_title, left(first.content, 42),'新对话') AS title, c.archived,
        (EXTRACT(EPOCH FROM COALESCE(last_msg.created_at,c.created_at))*1000)::double precision AS updated
      FROM conversations c
      LEFT JOIN conversation_messages first ON first.conversation_id=c.conversation_id AND first.seq=1
      LEFT JOIN conversation_messages last_msg ON last_msg.conversation_id=c.conversation_id AND last_msg.seq=c.last_message_seq
      WHERE c.user_id=$1 AND c.assistant_id=$2 AND c.conversation_id NOT LIKE 'codex:%' ORDER BY COALESCE(last_msg.created_at,c.created_at) DESC`,
      [owner.userId,owner.assistantId])
    return result.rows
  }

  async organize(scope: Scope, change: import('@aria/contracts/history').HistoryChange) {
    const rename = 'title' in change
    const result = await this.db.requireTransaction('conversations.organize').query(
      `UPDATE conversations SET ${rename ? 'custom_title' : 'archived'}=$4
       WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3 AND conversation_id NOT LIKE 'codex:%'`,
      [scope.conversationId, scope.userId, scope.assistantId, rename ? change.title : change.archived],
    )
    if (result.affectedRows !== 1) throw Error('NOT_FOUND')
  }

  async remove(scope: Scope) {
    const result = await this.db.requireTransaction('conversations.remove').query(
      'DELETE FROM conversations WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
      [scope.conversationId, scope.userId, scope.assistantId],
    )
    if (result.affectedRows !== 1) throw Error('DELETE_FAILED')
  }

  async create(scope: Scope): Promise<CreateResult> {
    const sql = this.db.requireTransaction('ConversationLog.create')
    if (!isScope(scope)) return { ok: false, code: 'INVALID_SCOPE' }
    const r = await sql.query(
      `INSERT INTO conversations (conversation_id, user_id, assistant_id, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT (conversation_id) DO NOTHING`,
      [scope.conversationId, scope.userId, scope.assistantId, this.clock.now()])
    if (r.affectedRows === 1) return { ok: true, created: true }
    return (await this.owned(sql, scope)) ? { ok: true, created: false } : { ok: false, code: 'SCOPE_CONFLICT' }
  }

  async append(input: AppendMessage): Promise<AppendResult> {
    const sql = this.db.requireTransaction('ConversationLog.append')
    if (!isScope(input.scope) || !isId(input.clientMessageId) || (input.role !== 'user' && input.role !== 'assistant') ||
        typeof input.content !== 'string' || !input.content.trim() || input.content.length > MAX_MESSAGE_CHARS) {
      return { ok: false, code: 'INVALID_MESSAGE' }
    }
    // 先锁住会话行，再去重和分配序号：并发写入按顺序进行，重复投递不占用序号。
    const conv = await this.owned(sql, input.scope, true)
    if (!conv) return { ok: false, code: 'NOT_FOUND' }
    const id = input.scope.conversationId
    const hash = fingerprint([input.role, input.content])
    const prior = await sql.query<{ seq: number; content_hash: string }>(
      'SELECT seq, content_hash FROM conversation_messages WHERE conversation_id = $1 AND client_message_id = $2',
      [id, input.clientMessageId])
    const found = prior.rows[0]
    if (found) {
      return found.content_hash === hash ? { ok: true, seq: found.seq, duplicate: true } : { ok: false, code: 'ID_REUSED' }
    }
    const seq = await this.bump(sql, id, 'last_message_seq', conv.last_message_seq)
    await sql.query(
      `INSERT INTO conversation_messages (conversation_id, seq, client_message_id, role, content, content_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, seq, input.clientMessageId, input.role, input.content, hash, this.clock.now()])
    return { ok: true, seq, duplicate: false }
  }

  async record(input: RecordEvent): Promise<RecordResult> {
    const sql = this.db.requireTransaction('ConversationLog.record')
    const invalid = { ok: false, code: 'INVALID_EVENT' } as const
    if (!isScope(input.scope) || !(EVENT_TYPES as readonly string[]).includes(input.type) || !isPlainData(input.data) ||
        (input.taskId !== undefined && !isId(input.taskId)) || (input.stepId !== undefined && !isId(input.stepId))) {
      return invalid
    }
    let body: string
    try {
      body = JSON.stringify(input.data)
    } catch {
      return invalid
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_EVENT_BYTES) return invalid
    const conv = await this.owned(sql, input.scope, true)
    if (!conv) return { ok: false, code: 'NOT_FOUND' }
    const id = input.scope.conversationId
    const seq = await this.bump(sql, id, 'last_event_seq', conv.last_event_seq)
    await sql.query(
      `INSERT INTO conversation_events (conversation_id, seq, type, task_id, step_id, data, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [id, seq, input.type, input.taskId ?? null, input.stepId ?? null, body, this.clock.now()])
    return { ok: true, seq }
  }

  async read(input: ReadHistory): Promise<HistoryResult> {
    if (!isScope(input.scope) || !Number.isSafeInteger(input.throughSeq) ||
        (input.afterSeq !== undefined && !Number.isSafeInteger(input.afterSeq))) {
      throw new Error('INVALID_HISTORY_READ')
    }
    const sql = this.db.sql()
    const conv = await this.owned(sql, input.scope)
    if (!conv) return { ok: false, code: 'NOT_FOUND' }
    const r = await sql.query<HistoryMessage>(
      `SELECT seq, role, content FROM conversation_messages
        WHERE conversation_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq`,
      [input.scope.conversationId, input.afterSeq ?? 0, input.throughSeq])
    return { ok: true, messages: r.rows, historyRevision: conv.history_revision }
  }

  // 先读会话计数再读消息：并发追加只会让快照多带新消息，客户端按序号去重即可。
  // 正式 PostgreSQL 上改用 REPEATABLE READ 读取同一快照。
  async snapshot(scope: Scope): Promise<ConversationSnapshot | null> {
    if (!isScope(scope)) return null
    const sql = this.db.sql()
    const conv = await this.owned(sql, scope)
    if (!conv) return null
    const r = await sql.query<MessageRow>(
      'SELECT seq, role, content, created_at FROM conversation_messages WHERE conversation_id = $1 ORDER BY seq',
      [scope.conversationId])
    return {
      messages: r.rows.map(m => ({ seq: m.seq, role: m.role, content: m.content, time: m.created_at.toISOString() })),
      lastEventSeq: conv.last_event_seq,
      historyRevision: conv.history_revision,
    }
  }

  async events(scope: Scope, afterSeq: number, limit = 200): Promise<EventsResult> {
    if (!isScope(scope) || !Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit)) {
      throw new Error('INVALID_EVENTS_READ')
    }
    const sql = this.db.sql()
    const conv = await this.owned(sql, scope)
    if (!conv) return { ok: false, code: 'NOT_FOUND' }
    if (afterSeq > conv.last_event_seq) return { ok: false, code: 'CURSOR_INVALID' }
    const r = await sql.query<EventRow>(
      `SELECT seq, type, task_id, step_id, data, created_at FROM conversation_events
        WHERE conversation_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [scope.conversationId, afterSeq, Math.min(Math.max(1, limit), MAX_EVENTS_PAGE)])
    return { ok: true, events: r.rows.map(toEvent), lastSeq: conv.last_event_seq }
  }

  private async owned(sql: Sql, scope: Scope, lock = false): Promise<ConversationRow | undefined> {
    const r = await sql.query<ConversationRow>(
      `SELECT user_id, assistant_id, history_revision, last_message_seq, last_event_seq
         FROM conversations WHERE conversation_id = $1${lock ? ' FOR UPDATE' : ''}`, [scope.conversationId])
    const row = r.rows[0]
    return row && row.user_id === scope.userId && row.assistant_id === scope.assistantId ? row : undefined
  }

  // column 只取自固定的两个列名，不来自外部输入。
  private async bump(sql: Sql, id: string, column: 'last_message_seq' | 'last_event_seq', current: number): Promise<number> {
    const next = current + 1
    const r = await sql.query(
      `UPDATE conversations SET ${column} = $2 WHERE conversation_id = $1 AND ${column} = $3`, [id, next, current])
    if (r.affectedRows !== 1) throw new Error('SEQ_CONFLICT')
    return next
  }
}
