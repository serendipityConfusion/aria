import { expect, test, vi } from 'vitest'
import { bundledPlugins, desktopBindings, parseEnvironment, systemPlugins } from '@aria/contracts/system-plugins'
import { registerProviders } from './registry.js'
import { LocalShell } from '../local-shell.js'

test('desktop providers reject conflicting registrations and respect installed plugins per assistant', async () => {
  const shell = new LocalShell(async () => '')
  const run = vi.fn(async () => ({}))
  const provider = {
    kind: 'shell' as const,
    skills: (id: string) => shell.plugins(id),
    run,
    routes: { 'shell/settings': () => ({}) },
  }
  const library = { skills: (id: string) => (id === 'life' ? shell.plugins(id) : []) }
  expect(() => registerProviders([provider, provider], library)).toThrow('DUPLICATE_PROVIDER')
  expect(() => registerProviders([provider, { ...provider, kind: 'extension' }], library)).toThrow('DUPLICATE_ROUTE')
  expect(() => registerProviders([{ ...provider, kind: 'script' }], library)).toThrow('DUPLICATE_PROVIDER')
  const registry = registerProviders([provider], library)
  expect(registry.settings('main')).toEqual({ shell: 'ready' })
  expect(registry.settings('life')).toEqual({ shell: 'conflict' })
  expect(registry.skills('life')).toHaveLength(1)
  expect(registry.skills('main')).toHaveLength(1)
  const impl = registry.skills('main')[0]!.tools[0]!.implementation!
  await registry.run(impl, {}, AbortSignal.timeout(1000))
  expect(run).toHaveBeenCalledOnce()
  expect(registerProviders([], library).settings('main')).toEqual({})
})
test('packaging, runtime bindings and form metadata agree', () => {
  expect(new Set(bundledPlugins).size).toBe(bundledPlugins.length)
  expect(new Set(desktopBindings).size).toBe(desktopBindings.length)
  for (const id of desktopBindings) expect(bundledPlugins).toContain(id.split('.')[0])
  for (const p of systemPlugins) if (p.settings) expect(p.fields?.length).toBeGreaterThan(0)
  expect(parseEnvironment('CI=true\nTZ=Asia/Shanghai')).toEqual({ CI: 'true', TZ: 'Asia/Shanghai' })
  for (const text of ['CI=true\nCI=false', 'PATH=/tmp', '__proto__=x', 'CI=x=y'])
    expect(() => parseEnvironment(text)).toThrow()
})

test('本机插件注册按宿主能力提供设置，配置跨重启保留并隔离助手', async () => {
  const { openHost } = await import('../host.js')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { randomBytes } = await import('node:crypto')
  const root = await mkdtemp(join(tmpdir(), 'aria-system-'))
  const seed = randomBytes(32)
  const bridge = vi.fn(async () => JSON.stringify({ tools: [], managed: [] }))
  const open = () => openHost(root, '../../plugins', '1'.repeat(64), seed, null, bridge)
  let host = await open()
  try {
    const get = (url: string, assistant = 'main') => host.request({ method: 'GET', url, assistant })
    expect(await get('library')).toMatchObject({ system: { shell: 'ready' } })
    const settings = { path: 'system', timeout: 120, env: { CI: 'true' } }
    await host.request({ method: 'POST', url: 'shell/settings', assistant: 'main', body: settings })
    await expect(host.request({ method: 'POST', url: 'shell/tools', assistant: 'main' })).rejects.toThrow(
      'INVALID_MESSAGE',
    )
    expect(bridge).not.toHaveBeenCalled()
    expect(await get('shell/tools')).toEqual({ tools: [], managed: [] })
    expect(bridge).toHaveBeenCalledWith({ kind: 'toolInventory' })
    await host.close()
    host = await open()
    expect(await get('shell/settings')).toEqual(settings)
    expect(await get('shell/settings', 'life')).toMatchObject({ timeout: 90, env: {} })
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
