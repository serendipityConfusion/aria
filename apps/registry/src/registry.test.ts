import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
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
