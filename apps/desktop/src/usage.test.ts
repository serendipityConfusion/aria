import { test, expect } from 'vitest'
import { createRuntime } from '@aria/assistant-core'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { Usage } from './usage.js'

test('直连明细按用户和助手隔离，新请求不改变向前翻页的边界', async () => {
  const db = await testDatabase()
  const runtime = await createRuntime(db, demoProvider, '../../plugins', [])
  try {
    const usage = new Usage(db)
    await db.sql().query(`
      INSERT INTO model_requests(id,user_id,assistant_id,conversation_id,profile_id,model,manifest,attempt,status,destination)
      SELECT n::text,CASE WHEN n=102 THEN 'other' ELSE 'u' END,
        CASE WHEN n=103 THEN 'life' ELSE 'main' END,'c','openai','本机模型','{}',1,'succeeded',
        CASE WHEN n=104 THEN 'local' ELSE '本机直连' END
      FROM generate_series(1,104) AS n`)
    expect(await usage.today('u', 'main')).toBe(101)
    const first = await usage.ledger('u', 'main', {})
    expect(first.more).toBe(true)
    expect(first.rows.map((r) => r.requestId)).toEqual(Array.from({ length: 100 }, (_, i) => String(101 - i)))
    await db.sql().query(`
      INSERT INTO model_requests(id,user_id,assistant_id,conversation_id,profile_id,model,manifest,attempt,status,destination)
      VALUES('new','u','main','c','openai','本机模型','{}',1,'sent','本机直连')`)
    const last = await usage.ledger('u', 'main', { before: first.rows.at(-1)!.seq })
    expect(last.more).toBe(false)
    expect(last.rows).toHaveLength(1)
    expect(last.rows[0]).toMatchObject({
      requestId: '1',
      priceSnapshot: null,
      usageState: null,
      inputTokens: null,
      outputTokens: null,
    })
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    const tomorrow = new Date(midnight)
    tomorrow.setDate(tomorrow.getDate() + 1)
    await db.sql().query(
      `UPDATE model_requests SET started_at = CASE id
        WHEN '1' THEN $1::timestamptz - interval '1 millisecond'
        WHEN '2' THEN $2::timestamptz
        ELSE $1::timestamptz END`,
      [midnight.toISOString(), tomorrow.toISOString()],
    )
    expect(await usage.today('u', 'main')).toBe(100)
    expect(await usage.today('u', 'life')).toBe(1)
    expect(await usage.today('other', 'main')).toBe(1)
  } finally {
    await runtime.stop()
    await db.close()
  }
})
