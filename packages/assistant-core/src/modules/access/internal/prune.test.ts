import { expect, test, vi } from 'vitest'
import { testDatabase } from '../../../platform/testing.js'
import { accessMigrations, localPolicy } from './policy.js'

test('subdirectory checks cannot overwrite a newer selection or restore an expired grant', async () => {
  const db = await testDatabase(accessMigrations)
  try {
    const owner = { userId: 'owner', assistantId: 'main' }
    const scope = { ...owner, conversationId: 'chat' }
    const security = vi.fn(async () => {})
    const policy = await localPolicy(
      db,
      owner,
      () => ({ deviceAllowed: true, profileId: 'model', compactProfile: 'model', destination: 'local' }),
      () => ({ recipient: 'model', destination: 'local' }),
      ['files.read'],
      ['files'],
      { security, history: async () => [] },
      ['main'],
      ['files.read'],
    )
    await db
      .sql()
      .query("UPDATE access_policies SET device_id='mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '项目' }),
      ])
    const select = (version: number, path: string) =>
      db.transaction(() =>
        policy.selectDirectory(scope, {
          version,
          revision: 1,
          confirm: true,
          directory: { rootId: 'root', path, identity: path },
        }),
      )
    await select(0, 'old')
    const changed = await policy.pruneSubdirectories(async (targets) => {
      expect(targets).toEqual([{ rootId: 'root', path: 'old', identity: 'old' }])
      await select(1, 'new')
      return new Set(['old'])
    })
    expect(changed).toBe(false)
    expect(await policy.fileScope(scope)).toMatchObject({ state: 'selected', path: 'new', version: 2 })
    expect(await policy.pruneSubdirectories(async () => new Set(['new']))).toBe(true)
    expect(await policy.fileScope(scope)).toEqual({ state: 'revoked', version: 3, pruned: true })
    expect(await policy.directoryScopes()).toEqual([])
    expect(security).toHaveBeenCalledWith('owner', 'directory.pruned', 1, 'main', expect.any(String))
    const probe = vi.fn(async () => new Set<string>())
    expect(await policy.pruneSubdirectories(probe)).toBe(false)
    expect(probe).not.toHaveBeenCalled()
    await select(3, 'new')
    expect(await policy.fileScope(scope)).not.toHaveProperty('pruned')
  } finally {
    await db.close()
  }
})
