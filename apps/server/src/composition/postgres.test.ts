import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgDriver } from '@aria/assistant-core/platform/postgres'
import { createRuntime, owner } from '@aria/assistant-core'
import { demoProvider } from '@aria/assistant-core/providers'

const url = process.env.ARIA_TEST_DATABASE_URL
test.skipIf(!url)('独立 PostgreSQL 上并发重复提交只领取一个任务，事务失败整笔回滚', async () => {
  const schema = 'aria_test_' + randomUUID().replaceAll('-', '')
  const admin = new Database(createPgDriver(url!))
  await admin.exec('CREATE SCHEMA ' + schema)
  const db = new Database(createPgDriver(url!, schema))
  try {
    const runtime = await createRuntime(db, demoProvider, '../../plugins')
    await runtime.start()
    try {
      const panel = await runtime.plugins.list(owner)
      const changes = await Promise.allSettled(
        ['writing', 'clock'].map((id) =>
          runtime.plugins.change(owner, { id, revision: panel.revision, enabled: false }),
        ),
      )
      expect(changes.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(changes.find((r) => r.status === 'rejected')?.reason.message).toBe('STALE_REVISION')
      const updated = await runtime.plugins.list(owner)
      expect(updated.history).toHaveLength(1)
      expect(updated.revision).toBe(panel.revision + 1)
      await runtime.plugins.change(owner, {
        id: updated.history[0]!.reference!,
        revision: updated.revision,
        enabled: true,
      })
      const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
      const settings = runtime.modelSettings
      const selection = {
        id: 'demo',
        confirm: true as const,
        revision: (await settings.list(owner)).revision,
        modelRouteId: runtime.modelFor('main').modelRouteId,
      }
      const picks = await Promise.allSettled([
        settings.select(owner, selection, scope.conversationId),
        settings.select(owner, selection, scope.conversationId),
      ])
      expect(picks.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect((await runtime.queries.snapshot(scope)).conversationModel?.id).toBe('demo')
      await settings.select(owner, { ...selection, id: null }, scope.conversationId)
      expect((await runtime.queries.snapshot(scope)).conversationModel?.id).toBeNull()
      const messages = await Promise.all(
        Array.from({ length: 6 }, () => runtime.commands.submit(scope, 'm1', '润色邮件')),
      )
      expect(new Set(messages.map((m) => m.taskId)).size).toBe(1)
      await runtime.idle()
      expect((await runtime.queries.snapshot(scope)).messages).toHaveLength(2)
      const clock = { ...owner, conversationId: await runtime.commands.create(owner) }
      await Promise.all(Array.from({ length: 4 }, () => runtime.commands.submit(clock, 'same', '伦敦现在几点')))
      await runtime.idle()
      expect((await runtime.queries.snapshot(clock)).messages.at(-1)?.content).toMatch(/伦敦.*\d\d:/)
      expect((await runtime.audit.search(clock)).map((a) => a.event)).toEqual([
        'tool.allowed',
        'tool.dispatched',
        'tool.succeeded',
      ])
      await expect(db.sql().query("UPDATE audit_events SET code='BAD'")).rejects.toThrow(/APPEND_ONLY/)
      expect((await db.sql().query('SELECT code,attempt FROM task_read_attempts')).rows).toEqual([
        { code: 'OK', attempt: 1 },
      ])
      const callId = (await runtime.audit.search(clock))[0]!.callId
      expect(await runtime.queries.toolCall(clock, callId)).toMatchObject({
        result: { zone: 'Europe/London' },
        attempts: [{ durationMs: expect.any(Number), code: 'OK' }],
      })
      const deletions = await Promise.allSettled([runtime.commands.remove(clock), runtime.commands.remove(clock)])
      expect(deletions.filter((d) => d.status === 'fulfilled')).toHaveLength(1)
      expect((await db.sql().query('SELECT 1 FROM audit_deletions')).rows).toHaveLength(1)
      expect((await db.sql().query('SELECT 1 FROM task_read_attempts')).rows).toHaveLength(0)
      await expect(runtime.queries.toolCall(clock, callId)).rejects.toThrow('NOT_FOUND')
      expect((await runtime.queries.snapshot(scope)).messages).toHaveLength(2)
      const security = await runtime.devices.status(owner)
      await runtime.devices.change(owner, { kind: 'permissions', enabled: true, revision: security.revision })
      const waiting = { ...owner, conversationId: await runtime.commands.create(owner) }
      await runtime.commands.submit(waiting, 'permission', '伦敦现在几点')
      await runtime.idle()
      const { requestId, revision } = (await runtime.queries.snapshot(waiting)).task!.permission!
      const votes = await Promise.allSettled(
        ['once', 'always'].map((choice) =>
          runtime.commands.decide(waiting, {
            actionId: randomUUID(),
            choice: choice as 'once' | 'always',
            requestId,
            revision,
          }),
        ),
      )
      expect(votes.filter((v) => v.status === 'fulfilled')).toHaveLength(1)
      await runtime.idle()
      expect((await runtime.audit.search(waiting)).filter((a) => a.event === 'tool.dispatched')).toHaveLength(1)
      expect((await runtime.queries.snapshot(waiting)).task?.status).toBe('completed')
      await expect(
        db.transaction(async () => {
          await db.sql().query('CREATE TABLE should_rollback (value text)')
          throw Error('rollback')
        }),
      ).rejects.toThrow('rollback')
      expect((await db.sql().query("SELECT to_regclass('should_rollback') AS name")).rows[0]?.name).toBeNull()
    } finally {
      await runtime.stop()
    }
  } finally {
    await db.close()
    await admin.exec('DROP SCHEMA ' + schema + ' CASCADE')
    await admin.close()
  }
})
