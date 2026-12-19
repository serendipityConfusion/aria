import { randomUUID, randomBytes } from 'node:crypto'
import { expect, test } from 'vitest'
import { testDatabase } from '../platform/testing.js'
import { createRuntime, owner } from './runtime.js'
import { demoProvider } from '../modules/models/internal/provider.js'
import type { CalendarRequest } from '../modules/devices/contract/index.js'

test('Codex uses an isolated device task, invalidates edited cards and reconciles a lost receipt without another create', async () => {
  const db = await testDatabase()
  const requests: CalendarRequest[] = []
  const key = randomBytes(32)
  let lost = true
  const start = async () => {
    const r = await createRuntime(db, demoProvider, '../../plugins', ['files', 'calendar'], {
      bindings: ['files.search', 'files.read', 'calendar.create', 'calendar.free_busy'],
      localDeviceKey: 'a'.repeat(64),
      receiptKey: key,
      calendarTransport: {
        async calendar(q) {
          requests.push(q)
          if (q.mode === 'probe') return { code: 'FREE', start: q.params.start }
          if (lost) return { code: 'UNKNOWN' }
          return { code: 'OK', receiptId: 'verified-1' }
        },
      },
    })
    await r.start()
    return r
  }
  let r = await start()
  try {
    await db
      .sql()
      .query(
        "UPDATE access_policies SET device_id='mac',name='Mac',calendar=$1,calendar_bound=true,root=$2,bound=true",
        [JSON.stringify({ id: 'system-default', alias: '默认日历' }), JSON.stringify({ id: 'global', alias: '全局' })],
      )
    const id = randomUUID()
    const tools = () => r.codexTools('main', id, 'local')
    const args = { start: '2099-03-01T14:00', duration: 60, title: '写周报' }
    const plan = async () => {
      await tools().start('calendar.create', args, randomUUID())
      await r.idle()
      const { write } = await tools().status()
      expect(write?.phase).toBe('prepared')
      const { revision, callId } = write!
      return { revision, callId, actionId: randomUUID(), choice: 'confirm' as const }
    }
    await expect(tools().start('files.list', {}, randomUUID())).rejects.toThrow('DIRECTORY_REQUIRED')
    await expect(tools().start('calendar.create', { ...args, confirm: true }, randomUUID())).rejects.toThrow(
      'INVALID_INPUT',
    )
    expect(
      (await db.sql().query("SELECT code FROM audit_events WHERE event='tool.denied' AND code='INVALID_INPUT'")).rows,
    ).toHaveLength(1)
    const stopped = await plan()
    await tools().finish()
    expect((await tools().status()).write).toBeNull()
    await expect(tools().act(stopped)).rejects.toThrow('STALE_REVISION')
    const interrupted = await plan()
    await r.stop()
    r = await start()
    await r.idle()
    expect((await tools().status()).write).toBeNull()
    await expect(tools().act(interrupted)).rejects.toThrow('STALE_REVISION')
    requests.length = 0
    const old = await plan()
    await tools().act({ ...old, choice: 'edit', actionId: randomUUID() })
    const confirm = await plan()
    await expect(tools().act(old)).rejects.toThrow('STALE_REVISION')
    expect(requests.map((q) => q.mode)).toEqual(['probe', 'probe'])
    await tools().act(confirm)
    await r.idle()
    expect((await tools().status()).write?.phase).toBe('reconciling')
    await expect(tools().remove()).rejects.toThrow('WRITE_PENDING')
    await r.stop()
    lost = false
    r = await start()
    await r.idle()
    expect(await tools().status()).toMatchObject({
      detail: { callId: confirm.callId, status: 'succeeded', result: { receiptId: 'verified-1' } },
    })
    expect(requests.filter((q) => q.mode === 'create')).toHaveLength(1)
    expect(await r.queries.list(owner)).toEqual([])
    expect((await db.sql().query('SELECT * FROM model_requests')).rows).toHaveLength(0)
    await tools().remove()
  } finally {
    await r.stop()
    await db.close()
  }
})

test('calendar grants are scoped to the assistant and Codex destination and removed with their conversation', async () => {
  const db = await testDatabase()
  const requests: CalendarRequest[] = []
  const r = await createRuntime(db, demoProvider, '../../plugins', ['calendar'], {
    bindings: ['calendar.create', 'calendar.free_busy'],
    localDeviceKey: 'a'.repeat(64),
    receiptKey: randomBytes(32),
    calendarTransport: {
      async calendar(q) {
        requests.push(q)
        if (q.mode !== 'probe') throw Error('Unexpected write')
        return { code: 'FREE', start: q.params.start }
      },
    },
  })
  try {
    await r.start()
    await db
      .sql()
      .query("UPDATE access_policies SET enabled=true,device_id='mac',name='Mac',calendar=$1,calendar_bound=true", [
        JSON.stringify({ id: 'system-default', alias: '默认日历' }),
      ])
    const id = randomUUID()
    const t = r.codexTools('main', id, 'local')
    const other = r.codexTools('main', id, 'external')
    const life = r.codexTools('life', id, 'local')
    const args = { start: '2099-03-01T14:00', duration: 60 }
    const propose = async (tools: typeof t) => {
      const call = await tools.start('calendar.free_busy', args, randomUUID())
      await r.idle()
      const { permission } = await tools.status(call)
      expect(permission?.toolId).toBe('calendar.free_busy')
      return { requestId: permission!.requestId, revision: permission!.revision, actionId: randomUUID() }
    }
    const deny = await propose(t)
    await t.decide({ ...deny, choice: 'deny' })
    await t.finish()
    expect(requests).toHaveLength(0)
    const grant = await propose(t)
    await t.decide({ ...grant, choice: 'always' })
    await r.idle()
    const call = (await t.status()).call!.callId
    expect((await t.status(call)).output).toEqual({
      start: args.start,
      end: '2099-03-01T15:00',
      free: true,
      timeZone: 'Asia/Shanghai',
    })
    expect((await other.status()).detail).toBeNull()
    expect((await life.status()).detail).toBeNull()
    await t.finish()
    await t.start('calendar.free_busy', args, randomUUID())
    await r.idle()
    expect(requests).toHaveLength(2)
    await t.finish()
    for (const scope of [life, other]) {
      await propose(scope)
      await scope.finish()
      await scope.remove()
    }
    expect(requests).toHaveLength(2)
    await t.remove()
    expect((await db.sql().query('SELECT grant_id FROM access_grants')).rows).toHaveLength(0)
    const { revision } = await r.plugins.list(owner)
    await r.plugins.change(owner, { id: 'calendar', revision, enabled: false })
    await expect(t.start('calendar.free_busy', args, randomUUID())).rejects.toThrow()
    expect(requests).toHaveLength(2)
  } finally {
    await r.stop()
    await db.close()
  }
})
