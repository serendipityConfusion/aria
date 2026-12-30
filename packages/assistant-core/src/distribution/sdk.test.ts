import { runScript } from '../platform/script.js'
import { test, expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises'
import { starter, checkPackage, readPackage, packPlugin, scaffold, writeLock, verifyLock } from './sdk.js'
import { compareVersions, compatibleUpdate } from './updates.js'
import type { RegistryRelease } from '@aria/contracts'
test('scaffold packs only referenced files, preserves source and rejects stale outputs and links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-sdk-'))
  try {
    const folder = join(dir, 'example')
    const out = join(dir, 'pkg.json')
    await scaffold(folder, 'example', 'skill')
    await expect(scaffold(folder, 'example', 'skill')).rejects.toThrow()
    await writeFile(join(folder, '.env'), 'ignore-me')
    const report = await packPlugin(folder, out, 'registry')
    expect(report.compatible).toBe(true)
    expect(await readFile(out, 'utf8')).not.toContain('ignore-me')
    expect(await checkPackage(await readPackage(out), 'registry')).toEqual(report)
    await expect(packPlugin(folder, out, 'registry')).rejects.toThrow()
    const path = join(folder, 'skills/run.md')
    await rm(path)
    await symlink(join(folder, '.env'), path)
    await expect(readPackage(folder)).rejects.toThrow('unreadable')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('SDK checks dependency versions and exports without executing code', async () => {
  const consumer = starter('total', 'consumer')
  const provider = starter('counter', 'script')
  expect((await checkPackage(consumer, 'desktop')).compatible).toBe(false)
  expect(await checkPackage(consumer, 'desktop', [provider])).toMatchObject({
    compatible: true,
    references: [{ status: 'restricted' }],
  })
  await expect(checkPackage(provider, 'registry')).rejects.toThrow()
  await expect(checkPackage(consumer, 'desktop', [provider, provider])).rejects.toThrow('DUPLICATE_PLUGIN')
  const manifest = provider.files[0]!
  manifest.text = manifest.text.replace('1.0.0', '2.0.0')
  expect(await checkPackage(consumer, 'desktop', [provider])).toMatchObject({
    compatible: false,
    references: [{ status: 'version' }],
  })
  expect(() => starter('../bad')).toThrow()
})
test('compatible updates respect pre-1.0 boundaries and numeric order', () => {
  const release = (version: string) => ({ version, id: 'demo', kind: 'plugin' }) as RegistryRelease
  expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0)
  expect(compatibleUpdate(release('0.2.0'), ['0.2.2', '0.2.11', '0.3.0'].map(release))?.version).toBe('0.2.11')
  expect(compatibleUpdate(release('0.0.1'), [release('0.0.2')])).toBeUndefined()
})

test('desktop starter runs in the script sandbox and same-version dependency edits invalidate the lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-lock-'))
  try {
    const lock = join(dir, 'plugin.lock')
    const provider = starter('counter', 'script')
    const consumer = starter('total', 'consumer')
    const script = provider.files.find((f) => f.path === 'scripts/count.js')!
    expect(await runScript(script.text, { text: 'ab中国' }, new AbortController().signal)).toEqual({ count: 4 })
    const report = await checkPackage(consumer, 'desktop', [provider])
    await writeLock(lock, report)
    await verifyLock(lock, report)
    await expect(writeLock(lock, report)).rejects.toThrow()
    script.text += '\n'
    await expect(verifyLock(lock, await checkPackage(consumer, 'desktop', [provider]))).rejects.toThrow(
      'DEPENDENCY_LOCK_MISMATCH',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('desktop compatibility uses the built-in shell declaration', async () => {
  const pkg = starter('total', 'consumer')
  pkg.files[0]!.text = pkg.files[0]!.text.replace('counter.count', 'shell.isolated')
  expect(await checkPackage(pkg, 'desktop')).toMatchObject({
    compatible: true,
    references: [{ status: 'restricted', version: '1.0.0' }],
  })
  await expect(checkPackage(pkg, 'registry')).rejects.toThrow()
})
