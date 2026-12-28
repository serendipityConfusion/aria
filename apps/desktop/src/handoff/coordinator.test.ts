import { test, expect, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { Coordinator } from './coordinator.js'
import type { HandoffProposal } from '@aria/contracts'

test('响应丢失、双窗口、重启、取消和接收方变化', async () => {
  const db = new Database(await createPgliteDriver('memory://'))
  const key = randomBytes(32)
  let running = false,
    version = '1',
    known = true
  const targets = new Set<string>()
  const create = vi.fn(async (_: string, id: string) => {
    targets.add(id)
    throw Error('response lost')
  })
  const ports = {
    fileTools: async () => [],
    source: async () => ({
      entries: [{ id: 'a', kind: 'user' as const, title: '', text: 'SECRET_GOAL' }],
      stamp: 'src',
      running,
      truncated: false,
    }),
    resolve: vi.fn(async () => ({
      stamp: version,
      recipient: 'localhost',
      model: 'mock',
      limit: 200,
      change: { id: 'test', revision: 0, confirm: true as const, modelRouteId: 'default' },
    })),
    create,
    inspect: async (_: string, id: string) => {
      if (!known) throw Error('offline')
      return targets.has(id) ? { id: 'test', modelRouteId: 'route' } : null
    },
  }
  const service = new Coordinator(db, key, ports)
  await service.init()
  async function prepare() {
    const proposal: HandoffProposal = {
      from: { engine: 'codex', conversationId: randomUUID() },
      to: { providerId: 'local:x', model: 'mock' },
      strategy: 'summary',
    }
    return {
      ...proposal,
      confirm: true as const,
      revision: (await service.preview('main', proposal)).revision,
      actionId: randomUUID(),
    }
  }
  try {
    const input = await prepare()
    const competitor = { ...input, actionId: randomUUID(), revision: (await service.preview('main', input)).revision }
    const [a, b] = await Promise.all([service.start('main', input), service.start('main', input)])
    expect(a.handoffId).toBe(b.handoffId)
    await expect(service.start('main', competitor)).rejects.toThrow('STALE_REVISION')
    expect(a.status).toBe('departed')
    expect(a.audit?.map((e) => e.event)).toEqual(['departing', 'ready'])
    expect(b.audit).toEqual(a.audit)
    expect(a.audit?.map((e) => Object.keys(e).sort())).toEqual(Array(2).fill(['at', 'engine', 'event', 'revision']))
    expect(JSON.stringify((await db.sql().query('select * from desktop_handoffs')).rows)).not.toContain('SECRET_GOAL')
    await service.recover()
    await service.recover()
    expect(create).toHaveBeenCalledTimes(1)
    await expect(service.start('main', { ...input, revision: randomUUID() })).rejects.toThrow('ID_REUSED')
    await expect(service.status('life', a.handoffId)).rejects.toThrow('NOT_FOUND')
    const change = { from: a.to!, retarget: a.handoffId, strategy: 'summary' as const, to: input.to }
    ports.resolve.mockResolvedValueOnce({ ...(await ports.resolve()), limit: 1 })
    await expect(service.preview('main', change)).rejects.toThrow('HANDOFF_BUDGET')
    expect((await service.preview('main', change)).text).toContain('SECRET_GOAL')
    running = true
    const pending = await service.start('main', await prepare())
    expect(pending.status).toBe('pending')
    expect((await service.cancel('main', pending.handoffId)).status).toBe('cancelled')
    const obsolete = await service.start('main', await prepare())
    version = '2'
    running = false
    await service.recover()
    expect(await service.status('main', obsolete.handoffId)).toMatchObject({ status: 'failed', code: 'STALE_REVISION' })
    expect(create).toHaveBeenCalledTimes(1)
    expect((await service.status('main', obsolete.handoffId)).audit?.map((e) => e.event)).toEqual(['pending', 'failed'])
    expect((await service.status('main', pending.handoffId)).audit?.map((e) => e.event)).toEqual([
      'pending',
      'cancelled',
    ])
    known = false
    const uncertain = await service.start('main', await prepare())
    expect(uncertain.status).toBe('departing')
    known = true
    await service.recover()
    expect((await service.status('main', uncertain.handoffId)).status).toBe('departed')
    expect((await service.status('main', uncertain.handoffId)).audit?.map((e) => e.event)).toEqual([
      'departing',
      'unknown',
      'ready',
    ])
    expect(create).toHaveBeenCalledTimes(2)
    running = true
    const queue = await service.start('main', await prepare())
    ports.resolve.mockClear()
    await service.recover()
    expect(ports.resolve).not.toHaveBeenCalled()
    running = false
    await Promise.all([service.recover(), service.recover()])
    expect((await service.status('main', queue.handoffId)).status).toBe('departed')
    expect(create).toHaveBeenCalledTimes(3)
    const unconfirmed = await prepare()
    service.beforeSwitch()
    await expect(service.start('main', unconfirmed)).rejects.toThrow('STALE_REVISION')
  } finally {
    await db.close()
  }
}, 30000)
