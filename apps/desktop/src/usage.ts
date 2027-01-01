import { validUnitPrice as valid } from '@aria/contracts/usage-cost'
import type { Database } from '@aria/assistant-core/platform/db'
import type { UsageCounts, UsageLedger, UsageRow, TokenPrice } from '@aria/contracts'

type Counter = Exclude<keyof UsageCounts, 'files' | 'calendar' | 'memories'>
export class Usage {
  constructor(private db: Database) {}
  async init() {
    await this.db.exec(
      'CREATE TABLE IF NOT EXISTS desktop_usage(assistant text NOT NULL, metric text NOT NULL, total bigint NOT NULL, PRIMARY KEY(assistant,metric))',
    )
  }
  async count(assistant: string, metric: Counter) {
    await this.db
      .sql()
      .query(
        'INSERT INTO desktop_usage VALUES($1,$2,1) ON CONFLICT(assistant,metric) DO UPDATE SET total=desktop_usage.total+1',
        [assistant, metric],
      )
  }
  async record(assistant: string, input: unknown) {
    const metric = (input as { metric?: unknown })?.metric
    if (
      (metric !== 'shown' && metric !== 'attached' && metric !== 'undo' && metric !== 'template') ||
      Object.keys(input as object).length !== 1
    )
      throw Error('INVALID_MESSAGE')
    await this.count(assistant, metric)
  }
  async price(user: string, assistant: string, input: unknown) {
    const { binding, price } = (input ?? {}) as { binding: string; price: TokenPrice | null }
    if (
      typeof binding !== 'string' ||
      !/^local:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(binding)
    )
      throw Error('INVALID_MESSAGE')
    if (price === null) {
      await this.db
        .sql()
        .query('DELETE FROM model_prices WHERE user_id=$1 AND assistant_id=$2 AND binding=$3', [
          user,
          assistant,
          binding,
        ])
      return null
    }
    if (
      !price ||
      !valid(price.input) ||
      !valid(price.output) ||
      typeof price.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(price.currency) ||
      Object.keys(price).length !== 3
    )
      throw Error('INVALID_MESSAGE')
    await this.db
      .sql()
      .query(
        'INSERT INTO model_prices(user_id,assistant_id,binding,price) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(user_id,assistant_id,binding) DO UPDATE SET price=excluded.price',
        [user, assistant, binding, JSON.stringify(price)],
      )
    return null
  }
  async today(user: string, assistant: string) {
    // Use the Mac's local day, just like the ledger's date filter. A day can span multiple pages.
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const { rows } = await this.db.sql().query<{ total: string | number }>(
      `SELECT count(*) AS total FROM model_requests
       WHERE user_id=$1 AND assistant_id=$2 AND destination='本机直连' AND started_at >= $3 AND started_at < $4`,
      [user, assistant, start.toISOString(), end.toISOString()],
    )
    return Number(rows[0]!.total)
  }
  async ledger(user: string, assistant: string, input: unknown): Promise<UsageLedger> {
    const { before } = (input ?? {}) as { before?: string }
    if (
      before !== undefined &&
      (typeof before !== 'string' || !/^\d{1,19}$/.test(before) || BigInt(before) > 9223372036854775807n)
    )
      throw Error('INVALID_MESSAGE')
    const { rows } = await this.db.sql().query<UsageRow>(
      `SELECT seq::text AS seq,id AS "requestId",conversation_id AS "conversationId",started_at AS "startedAt",model,manifest->>'localBinding' AS "localBinding",manifest->>'purpose' AS purpose,attempt,status,input_tokens AS "inputTokens",output_tokens AS "outputTokens",usage_state AS "usageState",usage_reason AS "usageReason",price_snapshot AS "priceSnapshot"
      FROM model_requests WHERE user_id=$1 AND assistant_id=$2 AND destination='本机直连' AND ($3::bigint IS NULL OR seq<$3::bigint) ORDER BY model_requests.seq DESC LIMIT 101`,
      [user, assistant, before ?? null],
    )
    const prices = before ? [] : await this.prices(user, assistant)
    return { rows: rows.slice(0, 100), more: rows.length > 100, prices }
  }
  async prices(user: string, assistant: string) {
    return (
      await this.db
        .sql()
        .query<UsageLedger['prices'][number]>(
          'SELECT binding,price FROM model_prices WHERE user_id=$1 AND assistant_id=$2',
          [user, assistant],
        )
    ).rows
  }
  async read(assistant: string): Promise<UsageCounts> {
    const counts: UsageCounts = {
      shown: 0,
      attached: 0,
      undo: 0,
      template: 0,
      turns: 0,
      enabled: 0,
      disabled: 0,
      files: 0,
      calendar: 0,
      memories: 0,
    }
    // Use the append-only audit so retries, receipt lookups and deleted chats
    // don't distort the number of distinct tool calls on this Mac.
    const { rows } = await this.db.sql().query<{ metric: keyof UsageCounts; total: number | string }>(
      `
      SELECT metric,total FROM desktop_usage WHERE assistant=$1
      UNION ALL SELECT 'memories',count(*) FROM desktop_personal WHERE assistant=$1
      UNION ALL SELECT split_part(tool_id,'.',1),count(DISTINCT call_id) FROM audit_events
        WHERE assistant_id=$1 AND (tool_id LIKE 'files.%' OR tool_id LIKE 'calendar.%')
        AND event IN ('tool.dispatched','write.dispatching') GROUP BY split_part(tool_id,'.',1)
    `,
      [assistant],
    )
    for (const row of rows) counts[row.metric] = Number(row.total)
    return counts
  }
}
