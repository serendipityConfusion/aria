import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import type { Provider } from './registry.js'
import type { ProjectBridge } from '@aria/assistant-core/platform/project'
import { type LocalShell, settings } from '../local-shell.js'
export async function shellProvider(
  db: Database,
  key: Buffer,
  shell: LocalShell,
  projectBridge: ProjectBridge,
): Promise<Provider> {
  await db
    .sql()
    .query('CREATE TABLE IF NOT EXISTS desktop_shell_settings(assistant text PRIMARY KEY,payload jsonb NOT NULL)')
  for (const row of (
    await db
      .sql()
      .query<{ assistant: string; payload: Record<string, unknown> }>('SELECT * FROM desktop_shell_settings')
  ).rows)
    shell.configure(row.assistant, JSON.parse(unprotect(key, row.assistant, row.payload)))

  return {
    kind: 'shell',
    run: shell.run,
    skills: (id) => shell.plugins(id),
    routes: {
      'shell/tools': async ({ method }) => {
        if (method !== 'GET') throw Error('INVALID_MESSAGE')
        return JSON.parse(await projectBridge({ kind: 'toolInventory' }))
      },
      'shell/jobs': ({ assistant, method }) => {
        if (method !== 'GET') throw Error('INVALID_MESSAGE')
        return shell.jobs(assistant)
      },
      'shell/settings': async ({ assistant, method, body }) => {
        if (method === 'GET') return shell.config(assistant)
        if (method !== 'POST') throw Error('INVALID_MESSAGE')
        const config = settings(body)
        await db
          .sql()
          .query(
            'INSERT INTO desktop_shell_settings VALUES($1,$2) ON CONFLICT(assistant) DO UPDATE SET payload=excluded.payload',
            [assistant, protect(key, assistant, JSON.stringify(config))],
          )
        return shell.configure(assistant, config)
      },
    },
  }
}
