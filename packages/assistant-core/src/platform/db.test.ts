import { afterEach, describe, expect, it } from 'vitest'
import { Database, TransactionError } from './db.js'
import { migrate } from './migrate.js'
import { testDatabase } from './testing.js'

const schema = [{ id: 'test/001', statements: ['CREATE TABLE items (id int PRIMARY KEY)'] }]
let db: Database
afterEach(async () => db?.close())

async function count() {
  const r = await db.sql().query<{ n: number }>('SELECT count(*)::int AS n FROM items')
  return r.rows[0]!.n
}

describe('Database', () => {
  it('提交事务内的写入，抛错时整体回滚', async () => {
    db = await testDatabase(schema)
    await db.transaction(async () => {
      await db.sql().query('INSERT INTO items VALUES (1)')
    })
    await expect(db.transaction(async () => {
      await db.sql().query('INSERT INTO items VALUES (2)')
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await count()).toBe(1)
  })

  it('嵌套调用加入外层事务，内层不能提前提交', async () => {
    db = await testDatabase(schema)
    await expect(db.transaction(async () => {
      await db.transaction(async () => {
        await db.sql().query('INSERT INTO items VALUES (1)')
      })
      throw new Error('outer fails')
    })).rejects.toThrow('outer fails')
    expect(await count()).toBe(0)
  })

  it('按事务类别检查调用位置', async () => {
    db = await testDatabase(schema)
    expect(() => db.requireTransaction('TaskManager.apply')).toThrow(TransactionError)
    expect(() => db.forbidTransaction('ModelPort.decide')).not.toThrow()
    await db.transaction(async () => {
      expect(() => db.requireTransaction('TaskManager.apply')).not.toThrow()
      expect(() => db.forbidTransaction('ModelPort.decide')).toThrow(/TX_FORBIDDEN/)
    })
  })

  it('迁移只执行一次，重复 ID 报错', async () => {
    db = await testDatabase(schema)
    expect(await migrate(db, schema)).toEqual([])
    await expect(migrate(db, [...schema, ...schema])).rejects.toThrow(/DUPLICATE_MIGRATION/)
  })
})
