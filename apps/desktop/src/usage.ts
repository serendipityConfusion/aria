import type { Database } from '@aria/assistant-core/platform/db'
import type { UsageCounts } from '@aria/contracts'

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
