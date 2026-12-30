import { test, expect } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '@aria/assistant-core/distribution/client'
import { starter } from '@aria/assistant-core/distribution/sdk'
import { type DesktopBundle, validateArtifact } from '@aria/assistant-core/distribution/format'
import { createRegistry } from './service.js'
import { keygen, signPackage } from './sign.js'

test('desktop packages require both signatures, review each version, preserve settings and cannot be installed on Web', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-publisher-'))
  const { app, publicKey } = await createRegistry(join(dir, 'repo'), 'test')
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const connect = { kind: 'connect' as const, origin, publicKey }
    const keyPath = join(dir, 'key')
    const key = await keygen(keyPath)
    const author2 = join(dir, 'other')
    await keygen(author2)
    const submit = async (bundle: DesktopBundle, version: string) =>
      app.inject({
        method: 'PUT',
        url: '/v1/packages/desktop/counter/' + version,
        headers: { authorization: 'Bearer test' },
        payload: bundle,
      })
    async function create(version: string, path = keyPath) {
      const pkg = starter('counter', 'script')
      pkg.files[0]!.text = pkg.files[0]!.text.replace('1.0.0', version)
      if (version === '1.1.0')
        pkg.files[0]!.text = pkg.files[0]!.text.replace('exports:\n  - counter.count', 'exports: []').replace(
          '    instructions:',
          '    dependencies: [{tool: shell.isolated, range: "^1.0.0"}]\n    instructions:',
        )
      const file = join(dir, version)
      await writeFile(file, JSON.stringify(pkg))
      await signPackage(file, file + '.signed', path, 'Ada', '文字', '数量')
      return JSON.parse(await readFile(file + '.signed', 'utf8')) as DesktopBundle
    }
    const initial = await create('1.0.0')
    const reserved = join(dir, 'reserved')
    await writeFile(reserved, JSON.stringify(starter('shell', 'script')))
    await expect(signPackage(reserved, reserved + '.signed', keyPath, 'Ada', '工具')).rejects.toThrow()
    const changed = structuredClone(initial)
    changed.publisher.name = 'Bob'
    await expect(validateArtifact('desktop', changed)).rejects.toThrow()
    const tampered = structuredClone(initial)
    tampered.package.files.at(-1)!.text += ' '
    expect((await submit(tampered, '1.0.0')).statusCode).toBe(400)
    const first = await submit(initial, '1.0.0')
    expect(first.statusCode).toBe(201)
    const digest = first.json().digest as string
    expect((await submit(await create('1.0.1', author2), '1.0.1')).statusCode).toBe(409)
    const web = new Library(join(dir, 'web'))
    await web.change('main', connect)
    await expect(web.change('main', { kind: 'review', digest })).rejects.toThrow('FORBIDDEN')
    const open = () => new Library(join(dir, 'desktop'), undefined, undefined, 'desktop')
    const desktop = open()
    await desktop.change('main', connect)
    await expect(desktop.change('main', { kind: 'download', digest })).rejects.toThrow('FORBIDDEN')
    const review = async (digest: string) => {
      const { review } = await desktop.change('main', { kind: 'review', digest })
      expect(review?.files.some((f) => f.path === 'scripts/count.js')).toBe(true)
      return { kind: 'accept' as const, token: review!.token, confirm: true as const, key, digest }
    }
    const canceled = await review(digest)
    await desktop.change('main', { kind: 'cancelReview', token: canceled.token })
    await expect(desktop.change('main', canceled)).rejects.toThrow('STALE_REVISION')
    const stale = await review(digest)
    await expect(desktop.change('life', stale)).rejects.toThrow('STALE_REVISION')
    await expect(desktop.change('main', stale)).rejects.toThrow('STALE_REVISION')
    await desktop.change('main', await review(digest))
    expect(desktop.skills('main')).toEqual([])
    await desktop.change('main', { kind: 'enable', digest })
    await desktop.change('main', { kind: 'skill', digest, skill: 'counter.run', enabled: false })
    expect(desktop.skills('main')[0]?.skills).toEqual([])
    const second = (await submit(await create('1.1.0'), '1.1.0')).json().digest as string
    await desktop.change('main', { kind: 'automatic', origin, publicKey, enabled: true })
    expect((await desktop.change('main', { kind: 'sync' })).updated).toEqual([])
    expect(desktop.panel('main').installed).toHaveLength(1)
    const diff = (await desktop.change('main', { kind: 'review', digest: second })).review!
    expect(diff.added).toEqual(['shell.isolated ^1.0.0'])
    expect(diff.removed).toEqual(['导出 counter.count'])
    await desktop.change('main', await review(second))
    await desktop.change('main', { kind: 'enable', digest: second })
    await desktop.change('life', { kind: 'enable', digest })
    const restarted = open()
    await restarted.load()
    expect(restarted.skills('main')[0]?.skills).toHaveLength(0)
    expect(restarted.skills('life')[0]?.skills).toHaveLength(1)
    const purge = { kind: 'purge' as const, digest, confirm: true as const, versions: [digest, second].sort() }
    await expect(restarted.change('main', { ...purge, versions: [digest] })).rejects.toThrow('STALE_REVISION')
    await expect(restarted.change('main', purge)).rejects.toThrow('PLUGIN_IN_USE')
    await restarted.change('main', { kind: 'revoke', key })
    expect(restarted.skills('life')).toHaveLength(0)
    await expect(restarted.change('main', { kind: 'enable', digest })).rejects.toThrow()
    await restarted.change('main', { kind: 'uninstall', digest, confirm: true, versions: purge.versions })
    expect(restarted.panel('main').installed).toHaveLength(1)
    await restarted.change('main', { ...purge, digest: second, versions: [second] })
    const empty = open()
    await empty.load()
    expect(empty.panel('main').installed).toEqual([])
    expect(empty.panel('main').damaged).toBe(false)
    expect(await readFile(join(dir, 'desktop', 'library.json'), 'utf8')).not.toContain('function run')
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
