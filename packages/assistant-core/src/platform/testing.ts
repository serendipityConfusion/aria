import { Database } from './db.js'
import { migrate, type Migration } from './migrate.js'
import { createPgliteDriver } from './pglite.js'

/** 每个测试一个独立的内存库，并执行给定模块的迁移。 */
export async function testDatabase(migrations: readonly Migration[] = []): Promise<Database> {
  const db = new Database(await createPgliteDriver())
  await migrate(db, migrations)
  return db
}
