import type { Database } from './db.js'

// 迁移按模块归属命名，例如 tasks/001_init。每个迁移在一个事务内执行，已执行的跳过。
export type Migration = Readonly<{ id: string; statements: readonly string[] }>

export async function migrate(db: Database, migrations: readonly Migration[]): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`)
  const ids = new Set<string>()
  const applied: string[] = []
  for (const migration of migrations) {
    if (ids.has(migration.id)) throw new Error(`DUPLICATE_MIGRATION: ${migration.id}`)
    ids.add(migration.id)
    await db.transaction(async () => {
      const sql = db.sql()
      const done = await sql.query('SELECT 1 FROM schema_migrations WHERE id = $1', [migration.id])
      if (done.rows.length > 0) return
      for (const statement of migration.statements) await sql.query(statement)
      await sql.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id])
      applied.push(migration.id)
    })
  }
  return applied
}
