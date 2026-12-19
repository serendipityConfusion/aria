import { test, expect } from 'vitest'
import { MemoryPlugin } from './index.js'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { MemoryPolicy, PersonalItem, PluginPanel } from '@aria/contracts'
import { openHost } from '../../host.js'

test('停用时撤销原有模型绑定、等待派发的 Codex 引用和在途自动保存，事务回滚不丢失绑定', async () => {
  const db = new Database(await createPgliteDriver('memory://'))
  const memory = new MemoryPlugin(db, randomBytes(32))
  let enabled = true
  const scope = { userId: 'owner', assistantId: 'main', conversationId: randomUUID() }
  const request = (url: string, body?: unknown) =>
    memory.request({ assistant: 'main', method: body ? 'POST' : 'GET', url, body })
  try {
    await memory.init(async () => enabled)
    const { policy } = (await request('personal/automatic', { enabled: true, version: null })) as {
      policy: MemoryPolicy
    }
    const [item] = (await request('personal', {
      action: 'save',
      entry: { kind: 'profile', text: '原有资料', pinned: true },
    })) as PersonalItem[]
    const selection = { automatic: policy.version, items: [{ id: item!.id, version: item!.version }] }
    const text = '我习惯先看结论'
    await db.transaction(() => memory.bind(scope, 3, 'recipient', selection))
    const hook = await memory.forReply(scope, 3, 'recipient', text)
    const marker = hook!.instruction.match(/<!--aria-[a-f0-9]+:/)![0]
    const turn = await memory.codex(
      {
        assistant: 'main',
        method: 'POST',
        url: 'agent/send',
        body: { text, id: randomUUID(), messageId: randomUUID() },
      },
      selection,
    )
    expect((await turn.resolve()).reference).toContain('原有资料')
    await expect(
      db.transaction(async () => {
        await memory.disable('main')
        throw Error('ROLLBACK')
      }),
    ).rejects.toThrow('ROLLBACK')
    expect(await memory.context(scope, 3, 'recipient')).toContain('原有资料')
    await db.transaction(() => memory.disable('main'))
    enabled = false
    await expect(turn.resolve()).rejects.toThrow('PLUGIN_DISABLED')
    await expect(memory.bind(scope, 4, 'recipient', selection)).rejects.toThrow('PLUGIN_DISABLED')
    expect(await memory.context(scope, 3, 'recipient')).toBeUndefined()
    expect(await memory.forReply(scope, 3, 'recipient', text)).toBeUndefined()
    enabled = true
    expect(await memory.context(scope, 3, 'recipient')).toBeUndefined()
    await expect(turn.resolve()).rejects.toThrow('PERSONAL_CHANGED')
    await hook!.save('好的。\\n' + marker + 'preference:' + text + '-->')
    expect(await request('personal')).toEqual([item])
  } finally {
    await db.close()
  }
}, 30000)

test('本机记忆插件按助手停用，拒绝旧引用，重启保留资料，重新启用不会恢复自动记忆', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-plugin-memory-'))
  const seed = randomBytes(32)
  const open = () => openHost(dir, '../../plugins', '2'.repeat(64), seed)
  let host = await open()
  const request = <T>(url: string, body?: unknown, assistant = 'main') =>
    host.request({ url, assistant, method: body === undefined ? 'GET' : 'POST', body }) as Promise<T>
  const plugin = (panel: PluginPanel) => panel.plugins.find((p) => p.id === 'aria-memory')
  const toggle = (enabled: boolean, revision: number) =>
    request<PluginPanel>('plugins', { id: 'aria-memory', enabled, revision })
  try {
    const panel = await request<PluginPanel>('plugins')
    expect(plugin(panel)).toMatchObject({ enabled: true, name: '个人记忆', skills: [], tools: [] })
    expect((await host.runtime.textSkills('main')).some((s) => s.pluginId === 'aria-memory')).toBe(false)
    const [saved] = await request<PersonalItem[]>('personal', {
      action: 'save',
      entry: { kind: 'preference', text: '先给摘要', pinned: true },
    })
    const { policy } = await request<{ policy: MemoryPolicy }>('personal/automatic', { enabled: true, version: null })
    const disabled = await toggle(false, panel.revision)
    expect(plugin(disabled)?.enabled).toBe(false)
    expect(disabled.history).toContainEqual(
      expect.objectContaining({ reference: 'aria-memory', event: 'plugin.disabled' }),
    )
    expect(plugin(await request<PluginPanel>('plugins', undefined, 'life'))?.enabled).toBe(true)
    expect((await host.runtime.settingsFor('main')).plugins).not.toContain('aria-memory')
    await expect(toggle(true, panel.revision)).rejects.toThrow('STALE_REVISION')
    for (const route of ['personal', 'personal/state', 'personal/stamp'])
      await expect(request(route)).rejects.toThrow('PLUGIN_DISABLED')
    await expect(request('personal', { action: 'delete', ...saved })).rejects.toThrow('PLUGIN_DISABLED')
    await expect(request('personal/automatic', policy)).rejects.toThrow('PLUGIN_DISABLED')
    await expect(request('agent/send', { personal: [saved] })).rejects.toThrow('PLUGIN_DISABLED')
    await expect(request('agent/send', { personal: { items: [], automatic: policy.version } })).rejects.toThrow(
      'PLUGIN_DISABLED',
    )
    expect(await request('personal', undefined, 'life')).toEqual([])
    await host.close()
    host = await open()
    const current = await request<PluginPanel>('plugins')
    expect(plugin(current)?.enabled).toBe(false)
    const active = await toggle(true, current.revision)
    expect(plugin(active)?.enabled).toBe(true)
    expect(await request('personal/state')).toMatchObject({ policy: { enabled: false }, items: [saved] })
    await expect(request('personal/automatic', policy)).rejects.toThrow('PERSONAL_CHANGED')
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
