import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import type { Provider } from './registry.js'
import { Extensions } from '../extensions.js'
export async function extensionProvider(db: Database, extKey: Buffer): Promise<Provider> {
  const extensions = new Extensions(async (id, data) => {
    await db
      .sql()
      .query(
        'INSERT INTO desktop_extensions VALUES($1,$2) ON CONFLICT(assistant) DO UPDATE SET payload=excluded.payload',
        [id, protect(extKey, id, data)],
      )
  })
  await db
    .sql()
    .query('CREATE TABLE IF NOT EXISTS desktop_extensions(assistant text PRIMARY KEY,payload jsonb NOT NULL)')
  for (const row of (
    await db.sql().query<{ assistant: string; payload: Record<string, unknown> }>('SELECT * FROM desktop_extensions')
  ).rows)
    extensions.restore(row.assistant, unprotect(extKey, row.assistant, row.payload))
  return {
    kind: 'extension',
    run: extensions.run,
    skills: (id) => extensions.plugins(id),
    routes: {
      extensions: ({ method, assistant, body }) => {
        if (method === 'GET') return extensions.panel(assistant)
        if (method !== 'POST' || !body) throw Error('INVALID_MESSAGE')
        return extensions.request(assistant, body as Record<string, unknown>)
      },
    },
  }
}
