import { PGlite } from '@electric-sql/pglite'
import type { Driver, QueryResult, Row, Sql } from './db.js'

// 开发与测试用驱动：PGlite 是编译成 WASM 的 PostgreSQL，行为与正式库一致。
// 生产环境改用 pg 驱动，模块代码不变。

type Queryable = {
  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>
}

function wrap(target: Queryable): Sql {
  return {
    async query<T extends Row = Row>(text: string, params: readonly unknown[] = []): Promise<QueryResult<T>> {
      const result = await target.query<T>(text, [...params])
      return { rows: result.rows, affectedRows: result.affectedRows ?? 0 }
    },
  }
}

export async function createPgliteDriver(dataDir?: string): Promise<Driver> {
  const db = dataDir ? await PGlite.create({ dataDir }) : await PGlite.create()
  return {
    base: wrap(db),
    begin: work => db.transaction(tx => work(wrap(tx))),
    exec: async script => {
      await db.exec(script)
    },
    close: () => db.close(),
  }
}
