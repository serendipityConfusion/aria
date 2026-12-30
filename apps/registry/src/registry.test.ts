import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { publish } from './publisher.js'
import { Library } from '@aria/assistant-core/distribution/client'
import { createRegistry } from './service.js'
import { validateArtifact, verifyCatalog } from '@aria/assistant-core/distribution/format'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { createRuntime, owner } from '@aria/assistant-core'
import { demoProvider } from '@aria/assistant-core/providers'
import { randomUUID } from 'node:crypto'
const template = {
  schemaVersion: 1 as const,
  id: 'starter',
  version: '1.0.0',
  name: '演示模板',
  format: 'openai' as const,
  candidates: [{ name: 'model', contextWindow: 8192, maxOutputTokens: 1024 }],
}
const plugin = (version: string) => ({
  files: [
    {
      path: 'manifest.yaml',
      text:
        'schemaVersion: 1\nid: minutes\nversion: "' +
        version +
        '"\nskills:\n  - id: minutes.record\n    name: 会议纪要\n    description: 整理会议纪要\n    instructions: skills/record.md\n    keywords: [会议纪要]',
    },
    { path: 'skills/record.md', text: '整理会议纪要 ' + version },
  ],
})
test('模板拒绝凭据、隐私字段和私网地址，技能拒绝多余、重复和越界文件', async () => {
  for (const extra of [
    { apiKey: 'x' },
    { proxy: 'x' },
    { baseUrl: 'http://test.org' },
    { baseUrl: 'https://192.168.2.1/' },
    { baseUrl: 'https://a:b@public.com' },
    { baseUrl: 'https://model.example.org/?token=x' },
    { candidates: [{ ...template.candidates[0]!, token: 'x' }] },
  ])
    await expect(validateArtifact('model-template', { ...template, ...extra })).rejects.toThrow()
  for (const path of ['../manifest.yaml', 'skills/record.md', 'skills/extra.md', 'run.sh'])
    await expect(
      validateArtifact('plugin', { files: [...plugin('1.0.0').files, { path, text: 'test' }] }),
    ).rejects.toThrow()
})
test('发布、签名、按端安装与启用、离线运行、版本回退、下架和本机篡改检测', async () => {
  const work = await mkdtemp(join(tmpdir(), 'aria-catalog-'))
  const { app, publicKey } = await createRegistry(join(work, 'registry'), 'test-only')
  const origin = await app.listen({ port: 0, host: '127.0.0.1' })
  const local = new Library(join(work, 'desktop')),
    web = new Library(join(work, 'web'), [origin])
  const headers = { authorization: 'Bearer test-only' }
  const url = '/v1/packages/plugin/minutes/'
  const put = (version: string, payload = plugin(version)) =>
    app.inject({ method: 'PUT', url: url + version, headers, payload })
  const db = await testDatabase()
  const runtime = await createRuntime(db, demoProvider, '../../plugins', ['writing'], { installedSkills: local.skills })
  try {
    expect((await app.inject({ method: 'PUT', url: url + '1.0.0', payload: plugin('1.0.0') })).statusCode).toBe(403)
    expect((await put('1.0.0')).statusCode).toBe(201)
    const one = (await put('1.0.0')).json().digest
    const mutation = plugin('1.0.0')
    mutation.files[1]!.text = 'other'
    expect((await put('1.0.0', mutation)).statusCode).toBe(409)
    const two = (await put('2.0.0')).json().digest
    const retired = await app.inject({
      method: 'PUT',
      url: '/v1/packages/model-template/starter/1.0.0',
      headers,
      payload: { ...template, format: 'codex' },
    })
    expect(retired.statusCode).toBe(400)
    const model = (
      await app.inject({ method: 'PUT', url: '/v1/packages/model-template/starter/1.0.0', headers, payload: template })
    ).json().digest
    const snapshot = await app.inject('/v1/catalog')
    expect(
      (await app.inject({ url: '/v1/catalog', headers: { 'if-none-match': String(snapshot.headers.etag) } }))
        .statusCode,
    ).toBe(304)
    const spoof = snapshot.json()
    spoof.catalog.revision++
    expect(() => verifyCatalog(spoof, publicKey)).toThrow('REGISTRY_SIGNATURE')
    const change = (kind: 'enable' | 'disable' | 'download', digest: string) => local.change('main', { kind, digest })
    await local.change('main', { kind: 'connect', origin, publicKey })
    await web.change('main', { kind: 'connect', origin, publicKey })
    expect((await change('download', model)).template).toEqual(template)
    await change('download', one)
    expect(local.skills('main')).toHaveLength(0)
    await change('enable', one)
    await change('download', two)
    await change('enable', two)
    expect(local.skills('main')[0]?.version).toBe('2.0.0')
    expect(local.skills('main', '1.0.0')[0]?.version).toBe('1.0.0')
    expect(local.skills('life')).toHaveLength(0)
    expect(web.panel('main').installed).toHaveLength(0)
    const withdraw = (revision: number) =>
      app.inject({ method: 'POST', headers, url: url + '2.0.0/withdraw', payload: { revision, reason: '已下架' } })
    expect((await withdraw(2)).statusCode).toBe(412)
    expect((await withdraw(3)).statusCode).toBe(200)
    await expect(web.change('main', { kind: 'download', digest: two })).rejects.toThrow('RELEASE_UNAVAILABLE')
    const audit = await readFile(join(work, 'registry', 'audit.jsonl'), 'utf8')
    expect(audit).not.toContain('test-only')
    expect(audit).not.toContain('整理会议纪要')
    expect(
      audit
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((e) => e.status === 'committed')
        .map((e) => e.action),
    ).toEqual(['publish', 'publish', 'publish', 'withdraw'])
    await local.change('main', { kind: 'refresh' })
    expect(local.skills('main')).toHaveLength(0)
    await expect(change('enable', two)).rejects.toThrow('RELEASE_UNAVAILABLE')
    await app.close()
    await change('enable', one)
    await local.change('main', { kind: 'disconnect' })
    const offline = new Library(join(work, 'desktop'))
    await offline.load()
    expect(offline.skills('main')[0]?.version).toBe('1.0.0')
    await expect(offline.change('main', { kind: 'enable', digest: two })).rejects.toThrow('RELEASE_UNAVAILABLE')
    await runtime.start()
    const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
    await runtime.commands.submit(scope, randomUUID(), '请整理会议纪要')
    await runtime.idle()
    expect((await runtime.queries.snapshot(scope)).events).toContainEqual(
      expect.objectContaining({
        type: 'step.started',
        data: expect.objectContaining({ mode: 'skill', skill: '会议纪要' }),
      }),
    )
    const file = join(work, 'desktop', 'library.json')
    await writeFile(file, (await readFile(file, 'utf8')).replace('整理会议纪要 1.0.0', '损坏'))
    await offline.load()
    expect(offline.panel('main').damaged).toBe(true)
    expect(offline.skills('main')).toHaveLength(0)
    await expect(offline.change('main', { kind: 'disconnect' })).rejects.toThrow('INVALID_PACKAGE')
    expect(await readFile(file, 'utf8')).toContain('损坏')
  } finally {
    await runtime.stop()
    await db.close()
    await app.close()
    await rm(work, { recursive: true, force: true })
  }
})

test('本机包离线验收，启用后匹配对话，保护已安装内容并隔离签名来源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-local-skill-'))
  const key = Buffer.alloc(32, 7)
  const local = new Library(join(dir, 'local'), undefined, key)
  const signed = new Library(join(dir, 'signed'), undefined, key)
  const web = new Library(join(dir, 'web'), [])
  const raw = JSON.stringify(plugin('1.0.0'))
  const { app, publicKey } = await createRegistry(join(dir, 'registry'), 'test-only')
  const db = await testDatabase()
  const runtime = await createRuntime(db, demoProvider, '../../plugins', ['writing'], { installedSkills: local.skills })
  try {
    await expect(web.previewLocal(raw)).rejects.toThrow('FORBIDDEN')
    const { digest } = await local.previewLocal(raw)
    await expect(local.installLocal('main', raw, 'wrong')).rejects.toThrow('STALE_REVISION')
    await local.installLocal('main', raw, digest)
    expect(local.skills('main')).toEqual([])
    await local.change('main', { kind: 'enable', digest })
    await runtime.start()
    const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
    await runtime.commands.submit(scope, randomUUID(), '请整理会议纪要')
    await runtime.idle()
    expect((await runtime.queries.snapshot(scope)).events).toContainEqual(
      expect.objectContaining({
        type: 'step.started',
        data: expect.objectContaining({ mode: 'skill', skill: '会议纪要' }),
      }),
    )
    const origin = await app.listen({ port: 0, host: '127.0.0.1' })
    const response = await app.inject({
      method: 'PUT',
      url: '/v1/packages/plugin/minutes/1.0.0',
      headers: { authorization: 'Bearer test-only' },
      payload: plugin('1.0.0'),
    })
    expect(response.json().digest).toBe(digest)
    for (const library of [local, signed]) await library.change('main', { kind: 'connect', origin, publicKey })
    await expect(local.change('main', { kind: 'download', digest })).rejects.toThrow('IMMUTABLE_VERSION')
    await signed.change('main', { kind: 'download', digest })
    await expect(signed.previewLocal(raw)).rejects.toThrow('IMMUTABLE_VERSION')
    const file = join(dir, 'local', 'library.json')
    const state = JSON.parse(await readFile(file, 'utf8'))
    state.local[0].digest = 'e'.repeat(64)
    await writeFile(file, JSON.stringify(state))
    await local.load()
    expect(local.panel('main').damaged).toBe(true)
    expect(local.skills('main')).toEqual([])
  } finally {
    await runtime.stop()
    await db.close()
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('opt-in signed updates, pinned rollback, assistant isolation and cached offline activation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-updates-'))
  const { app, publicKey } = await createRegistry(join(dir, 'server'), 'test-only')
  const origin = await app.listen({ port: 0, host: '127.0.0.1' })
  const library = join(dir, 'library')
  const client = new Library(library)
  const put = async (version: string) =>
    (
      await app.inject({
        method: 'PUT',
        headers: { authorization: 'Bearer test-only' },
        url: '/v1/packages/plugin/minutes/' + version,
        payload: plugin(version),
      })
    ).json().digest as string
  try {
    const first = await put('1.0.0')
    await client.change('main', { kind: 'connect', origin, publicKey })
    await client.change('main', { kind: 'download', digest: first })
    for (const id of ['main', 'life']) await client.change(id, { kind: 'enable', digest: first })
    const second = await put('1.10.0')
    await put('1.9.0')
    await put('2.0.0')
    expect((await client.change('main', { kind: 'sync' })).panel.source?.revision).toBe(1)
    const panel = (await client.change('main', { kind: 'refresh' })).panel
    expect(panel.installed[0]?.update).toEqual({ digest: second, version: '1.10.0' })
    await expect(
      client.change('main', { kind: 'automatic', enabled: true, origin, publicKey: 'other' }),
    ).rejects.toThrow('STALE_REVISION')
    await client.change('main', { kind: 'automatic', enabled: true, origin, publicKey })
    expect((await client.change('main', { kind: 'sync' })).updated).toEqual(['minutes 1.10.0'])
    expect(client.skills('main')[0]?.version).toBe('1.10.0')
    expect(client.skills('life')[0]?.version).toBe('1.0.0')
    expect(client.panel('life').updates?.enabled).toBe(false)
    expect(client.panel('main').updates?.due).toBe(false)
    const checked = Date.parse(client.panel('main').updates!.checkedAt!)
    const now = vi.spyOn(Date, 'now')
    try {
      now.mockReturnValue(checked + 86400000 - 1)
      expect(client.panel('main').updates?.due).toBe(false)
      now.mockReturnValue(checked + 86400000)
      expect(client.panel('main').updates?.due).toBe(true)
    } finally {
      now.mockRestore()
    }
    const restarted = new Library(library)
    await restarted.load()
    expect(restarted.panel('main').installed.find((i) => i.active)?.rollback?.digest).toBe(first)
    await restarted.change('main', { kind: 'rollback', digest: second, target: first })
    await expect(restarted.change('main', { kind: 'rollback', digest: second, target: first })).rejects.toThrow(
      'STALE_REVISION',
    )
    expect((await restarted.change('main', { kind: 'refresh' })).updated).toEqual([])
    expect(restarted.panel('main').installed.find((i) => i.active)?.pinned).toBe(true)
    await restarted.change('main', { kind: 'update', digest: first, target: second })
    expect(restarted.panel('main').installed.find((i) => i.active)?.pinned).toBeUndefined()
    await app.close()
    await restarted.change('main', { kind: 'rollback', digest: second, target: first })
    expect(restarted.skills('main')[0]?.version).toBe('1.0.0')
    await restarted.change('main', { kind: 'disconnect' })
    expect(restarted.panel('main').updates?.enabled).toBe(false)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
test('damaged upgrade does not partially activate or persist a batch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-updates-'))
  const registry = join(dir, 'server')
  const { app, publicKey } = await createRegistry(registry, 'test-only')
  const origin = await app.listen({ port: 0, host: '127.0.0.1' })
  const client = new Library(join(dir, 'client'))
  const put = async (id: string, version: string) => {
    const payload = plugin(version)
    payload.files[0]!.text = payload.files[0]!.text.replaceAll('minutes', id)
    const res = await app.inject({
      method: 'PUT',
      headers: { authorization: 'Bearer test-only' },
      url: '/v1/packages/plugin/' + id + '/' + version,
      payload,
    })
    expect(res.statusCode).toBe(201)
    return res.json().digest as string
  }
  try {
    await client.change('main', { kind: 'connect', origin, publicKey })
    for (const id of ['first', 'second']) {
      const digest = await put(id, '1.0.0')
      await client.change('main', { kind: 'download', digest })
      await client.change('main', { kind: 'enable', digest })
    }
    await put('first', '1.1.0')
    const broken = await put('second', '1.1.0')
    await writeFile(join(registry, broken + '.json'), '{}')
    await client.change('main', { kind: 'automatic', enabled: true, origin, publicKey })
    await expect(client.change('main', { kind: 'sync' })).rejects.toThrow()
    expect(client.panel('main').installed).toHaveLength(2)
    const restarted = new Library(join(dir, 'client'))
    await restarted.load()
    expect(restarted.skills('main').map((p) => p.version)).toEqual(['1.0.0', '1.0.0'])
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('switching registry clears consent, and neither a foreign package nor a withdrawn backup can be activated as an update', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-sources-'))
  const a = await createRegistry(join(dir, 'a'), 'test-only')
  const b = await createRegistry(join(dir, 'b'), 'test-only')
  const client = new Library(join(dir, 'client'))
  const headers = { authorization: 'Bearer test-only' }
  const url = '/v1/packages/plugin/minutes/'
  const put = async (server: typeof a, version: string) =>
    (await server.app.inject({ method: 'PUT', url: url + version, headers, payload: plugin(version) })).json()
      .digest as string
  try {
    const origin = await a.app.listen({ port: 0, host: '127.0.0.1' })
    const other = await b.app.listen({ port: 0, host: '127.0.0.1' })
    const connect = { kind: 'connect' as const, origin, publicKey: a.publicKey }
    const first = await put(a, '1.0.0')
    await client.change('main', connect)
    await client.change('main', { kind: 'download', digest: first })
    await client.change('main', { kind: 'enable', digest: first })
    await client.change('main', { kind: 'automatic', enabled: true, origin, publicKey: a.publicKey })
    const foreign = await put(b, '1.2.0')
    const switched = (await client.change('main', { kind: 'connect', origin: other, publicKey: b.publicKey })).panel
    expect(switched.updates?.enabled).toBe(false)
    expect(switched.sources.map((s) => s.origin)).toEqual([other, origin])
    const restored = new Library(join(dir, 'client'))
    await restored.load()
    expect(restored.panel('main').sources).toEqual(switched.sources)
    await expect(client.change('main', { kind: 'forget', origin: other, publicKey: b.publicKey })).rejects.toThrow(
      'STALE_REVISION',
    )
    await client.change('main', { kind: 'forget', origin, publicKey: a.publicKey })
    expect(client.panel('main').sources.map((s) => s.origin)).toEqual([other])
    expect(switched.installed[0]?.otherSource).toBe(true)
    expect(switched.installed[0]?.update).toBeUndefined()
    await expect(client.change('main', { kind: 'download', digest: foreign })).rejects.toThrow('IMMUTABLE_VERSION')
    const second = await put(a, '1.1.0')
    await client.change('main', connect)
    await client.change('main', { kind: 'update', digest: first, target: second })
    await client.change('main', { kind: 'disable', digest: second })
    await client.change('main', { kind: 'enable', digest: first })
    expect(client.panel('main').installed[0]?.pinned).toBe(true)
    await client.change('main', { kind: 'disable', digest: first })
    await client.change('main', { kind: 'enable', digest: second })
    expect(client.panel('main').installed[1]?.pinned).toBeUndefined()
    expect(
      (
        await a.app.inject({
          method: 'POST',
          headers,
          url: url + '1.0.0/withdraw',
          payload: { revision: 2, reason: '撤回' },
        })
      ).statusCode,
    ).toBe(200)
    await client.change('main', { kind: 'refresh' })
    expect(client.panel('main').installed[1]?.rollback).toBeUndefined()
    await expect(client.change('main', { kind: 'rollback', digest: second, target: first })).rejects.toThrow(
      'STALE_REVISION',
    )
  } finally {
    await a.app.close()
    await b.app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('publisher verifies the pinned key before writing and checks the signed result after publishing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-publish-'))
  const { app, publicKey } = await createRegistry(join(dir, 'registry'), 'test-only')
  let writes = 0
  app.addHook('onRequest', async (request) => {
    if (request.method === 'PUT') writes++
  })
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const file = join(dir, 'minutes.json')
    await writeFile(file, JSON.stringify(plugin('1.0.0')))
    vi.stubEnv('ARIA_REGISTRY_URL', origin)
    vi.stubEnv('ARIA_REGISTRY_WRITE_TOKEN', 'test-only')
    vi.stubEnv('ARIA_REGISTRY_PUBLIC_KEY', 'wrong')
    await expect(publish('plugin', file)).rejects.toThrow('REGISTRY_SIGNATURE')
    expect(writes).toBe(0)
    vi.stubEnv('ARIA_REGISTRY_PUBLIC_KEY', publicKey)
    await publish('plugin', file)
    expect(writes).toBe(1)
    const before = await (await fetch(origin + '/v1/catalog')).json()
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (writes === 2 && String(url).endsWith('/v1/catalog')) return Response.json(before)
      return realFetch(url, options)
    })
    await writeFile(file, JSON.stringify(plugin('1.1.0')))
    await expect(publish('plugin', file)).rejects.toThrow('仓库已接收')
    expect(writes).toBe(2)
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
