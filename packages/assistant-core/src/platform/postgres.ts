import { Pool, type PoolClient } from 'pg'
import type { Driver, Row, Sql } from './db.js'

function connection(client: Pool | PoolClient): Sql {
  return {
    async query<T extends Row>(text: string, params: readonly unknown[] = []) {
      const r = await client.query<T>(text, [...params])
      return { rows: r.rows, affectedRows: r.rowCount ?? 0 }
    },
  }
}
export function createPgDriver(connectionString: string, schema?: string): Driver {
  if (schema && !/^[a-z][a-z0-9_]+$/.test(schema)) throw Error('INVALID_SCHEMA')
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5000,
    ...(schema ? { options: '-c search_path=' + schema } : {}),
  })
  pool.on('error', () => console.error('POSTGRES_CONNECTION_LOST'))
  return {
    base: connection(pool),
    async begin(work) {
      const client = await pool.connect()
      let healthy = true
      try {
        await client.query('BEGIN')
        const output = await work(connection(client))
        await client.query('COMMIT')
        return output
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          healthy = false
        }
        throw error
      } finally {
        client.release(!healthy)
      }
    },
    async exec(script) {
      await pool.query(script)
    },
    close: () => pool.end(),
  }
}
