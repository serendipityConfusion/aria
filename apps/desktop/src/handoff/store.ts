import type { HandoffAudit, HandoffStart, HandoffStatus } from '@aria/contracts'
import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'

export type RecordData = {
  assistant: string
  input: HandoffStart
  retarget?: HandoffStart
  status: HandoffStatus
  target: string
  stamp: string
  recipient: string
  model: string
  pin: string
  text: string
  version: number
  route?: string
  targetEngine?: 'direct' | 'codex'
  dispatch?: { messageId: string; threadId: string }
  first?: { seq: number; clientMessageId: string }
}
export const currentChoice = (r: RecordData) => (r.retarget ?? r.input).to

type Row = {
  assistant: string
  id: string
  action_id: string
  source_key: string
  target_key: string
  phase: string
  version: number
  target_removed: boolean
  payload: Record<string, unknown>
}
const aad = ({
  assistant,
  id,
  action_id,
  source_key,
  target_key,
  version,
  phase,
  target_removed,
}: Omit<Row, 'payload'>) =>
  JSON.stringify([assistant, id, action_id, source_key, target_key, version, phase, target_removed])

// Persist the transition with the sealed record and the same optimistic revision.
// Direct binding confirms local acceptance only, never provider delivery.
function transition(r: RecordData): HandoffAudit['event'] | undefined {
  const s = r.status
  if (s.targetRemoved || !s.from) return 'removed'
  if (s.code === 'RESULT_UNKNOWN') return 'unknown'
  if (s.status !== 'departed') return s.status
  if (s.delivery === 'unknown') return 'deliveryUnknown'
  if (s.delivery === 'sent' || s.delivery === 'bound') return s.delivery
  if (s.awaitingMessage) return r.retarget ? 'retargeted' : 'ready'
  if (r.first && r.text) return 'accepted'
}

export class HandoffStore {
  constructor(
    private db: Database,
    private key: Buffer,
  ) {}
  init() {
    return this.db.exec(`CREATE TABLE IF NOT EXISTS desktop_handoffs (
      assistant text NOT NULL, id text PRIMARY KEY, action_id text NOT NULL,
      source_key text NOT NULL, target_key text NOT NULL, phase text NOT NULL,
      version integer NOT NULL, target_removed boolean NOT NULL DEFAULT false,
      payload jsonb NOT NULL,
      UNIQUE (assistant, action_id), UNIQUE (assistant, target_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS desktop_handoffs_one_source ON desktop_handoffs (assistant, source_key)
    WHERE phase IN ('pending','departing','departed') AND NOT target_removed;`)
  }
  private async read(where: string, args: string[]) {
    const { rows } = await this.db.sql().query<Row>('SELECT * FROM desktop_handoffs WHERE ' + where, args)
    return rows.map((r) => JSON.parse(unprotect(this.key, aad(r), r.payload)) as RecordData)
  }
  async find(assistant: string, field: 'id' | 'action_id' | 'target_key', value: string) {
    return (await this.read('assistant=$1 AND ' + field + '=$2', [assistant, value]))[0]
  }
  source(assistant: string, id: string, engine: 'codex' | 'direct' = 'codex') {
    return this.read('assistant=$1 AND source_key=$2', [assistant, engine + ':' + id])
  }
  all(assistant: string) {
    return this.read('assistant=$1', [assistant])
  }
  async needsCheck() {
    return !!(
      await this.db
        .sql()
        .query(
          "SELECT 1 FROM desktop_handoffs WHERE phase='departing' OR (phase='pending' AND source_key LIKE 'direct:%') LIMIT 1",
        )
    ).rows.length
  }
  codexTargets() {
    return this.read("phase='departed' AND target_key LIKE 'codex:%' AND NOT target_removed", [])
  }
  unfinished() {
    return this.read("phase IN ('pending','departing')", [])
  }
  async save(r: RecordData) {
    const { assistant, input, status, version } = r
    const row = {
      assistant,
      id: status.handoffId,
      action_id: input.actionId,
      source_key: input.from.engine + ':' + input.from.conversationId,
      target_key: (r.targetEngine ?? 'direct') + ':' + r.target,
      phase: status.status,
      version: version + 1,
      target_removed: !!status.targetRemoved,
    }
    const event = transition(r)
    const next = event
      ? {
          ...status,
          audit: [
            ...(status.audit ?? []),
            {
              revision: row.version,
              at: status.updatedAt,
              event,
              engine: r.targetEngine ?? ('direct' as const),
            },
          ],
        }
      : status
    const payload = JSON.stringify(
      protect(this.key, aad(row), JSON.stringify({ ...r, status: next, version: row.version })),
    )
    const sql = this.db.sql()
    const result =
      version === 0
        ? await sql.query('INSERT INTO desktop_handoffs VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING', [
            row.assistant,
            row.id,
            row.action_id,
            row.source_key,
            row.target_key,
            row.phase,
            row.version,
            row.target_removed,
            payload,
          ])
        : await sql.query(
            'UPDATE desktop_handoffs SET phase=$1,version=version+1,target_removed=$2,payload=$3,target_key=$7 WHERE assistant=$4 AND id=$5 AND version=$6',
            [row.phase, row.target_removed, payload, assistant, row.id, version, row.target_key],
          )
    if (result.affectedRows !== 1) throw Error('STALE_REVISION')
    if (next.audit) status.audit = next.audit
    r.version++
  }
}
