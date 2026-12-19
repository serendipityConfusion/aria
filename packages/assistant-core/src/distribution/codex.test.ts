import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import { Library, ImportPreviews } from './client.js'
import { loadCatalog } from '../modules/plugins/internal/catalog.js'

const skill = {
  path: 'SKILL.md',
  text: '---\r\nname: poem-check\r\ndescription: >-\r\n  检查唐诗格律和押韵\r\n---\r\n核对 references/诗词/rules.md 和 scripts/check.py。',
}
const ref = { path: 'references/诗词/rules.md', text: '仅命中时发送' }
const policy = {
  path: 'agents/openai.yaml',
  text: 'interface:\n  display_name: 格律检查\npolicy:\n  allow_implicit_invocation: false',
}
const pack = (files: unknown[]) => JSON.stringify({ kind: 'codex-skill', files, scripts: ['scripts/check.py'] })
const assistant = { assistantId: 'main', userId: 'a' }
test('Codex 技能按助手启用、加密恢复，按策略显式或按描述匹配，版本可回退', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-skill-'))
  try {
    const key = randomBytes(32)
    const lib = new Library(dir, undefined, key)
    const raw = pack([skill, policy, ref])
    const p = await lib.previewLocal(raw)
    expect(p).toMatchObject({
      name: '格律检查',
      tools: [],
      codex: { name: 'poem-check', implicit: false, references: [ref.path], scripts: ['scripts/check.py'] },
    })
    expect(JSON.stringify(p)).not.toContain(ref.text)
    expect((await lib.previewLocal(pack([ref, policy, skill]))).digest).toBe(p.digest)
    await lib.installLocal('main', raw, p.digest)
    expect(lib.skills('main')).toHaveLength(0)
    await lib.change('main', { kind: 'enable', digest: p.digest })
    expect(await readFile(join(dir, 'library.json'), 'utf8')).not.toContain('格律')
    const next = new Library(dir, undefined, key)
    await next.load()
    expect(next.skills('life')).toHaveLength(0)
    const cat = await loadCatalog('', assistant, [], undefined, undefined, undefined, next.skills)
    const query = '请帮我检查唐诗格律和押韵'
    expect(await cat.search({ assistant, query, keywords: ['$poem-check'] })).toMatchObject({ hits: [] })
    const v2 = pack([skill, ref])
    const p2 = await next.previewLocal(v2)
    expect(p2.id).toBe(p.id)
    expect(p2.version).not.toBe(p.version)
    await next.installLocal('main', v2, p2.digest)
    await next.change('main', { kind: 'enable', digest: p2.digest })
    expect(await cat.search({ assistant, query })).toMatchObject({ hits: [{ version: p2.version }] })
    expect(await cat.search({ assistant, query: '请校对唐诗的格律' })).toMatchObject({
      hits: [{ version: p2.version }],
    })
    expect(await cat.search({ assistant, query: 'hello', keywords: ['$poem-check'] })).toMatchObject({
      hits: [{ version: p2.version }],
    })
    expect(await cat.load({ assistant, skillId: p.skills[0]!.id, version: p.version })).toMatchObject({
      ok: true,
      skill: { name: '格律检查' },
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('拒绝不合法的元数据、重复文件、越界引用和脚本正文', async () => {
  const lib = new Library('', undefined, randomBytes(32))
  for (const files of [
    [skill, skill],
    [skill, { ...ref, path: 'references/../a.md' }],
    [skill, { ...ref, path: 'scripts/check.py' }],
    [skill, { ...policy, text: 'policy: {allow_implicit_invocation: no}' }],
    [skill, { ...ref, path: 'references/a.js' }],
    ...[
      'name: invalid name',
      'name: &n poem-check\nother: *n',
      'name: poem-check\nname: two',
      'missing: poem-check',
    ].map((v) => [{ ...skill, text: skill.text.replace('name: poem-check', v) }]),
  ]) {
    await expect(lib.previewLocal(pack(files))).rejects.toThrow('INVALID_CODEX_SKILL')
  }
})

test('批量校验所有预览后一次落盘，激活仅限当前助手；旧版仍能加载', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-batch-'))
  try {
    const lib = new Library(dir, undefined, randomBytes(32))
    const batch = await Promise.all(
      ['alpha', 'beta'].map(async (name) => {
        const raw = pack([{ ...skill, text: skill.text.replace('poem-check', name) }])
        return { raw, digest: (await lib.previewLocal(raw)).digest }
      }),
    )
    await expect(lib.installBatch('main', [batch[0]!, { ...batch[1]!, digest: 'wrong' }], true)).rejects.toThrow(
      'STALE_REVISION',
    )
    expect(lib.panel('main').installed).toHaveLength(0)
    await expect(readFile(join(dir, 'library.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await lib.installBatch('main', batch, true)
    expect(lib.skills('main')).toHaveLength(2)
    expect(lib.skills('life')).toHaveLength(0)
    const raw = batch[0]!.raw.replace('核对', '验证')
    const next = { raw, digest: (await lib.previewLocal(raw)).digest }
    await lib.installBatch('main', [next], true)
    expect(lib.panel('main').installed.map((i) => i.active)).toEqual([false, true, true])
    expect(lib.skills('main', batch[0]!.digest.slice(0, 12))).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('可执行脚本必须有同路径的已校验源码；Web 不接收 Python 和 Shell 正文', async () => {
  const web = new Library('', undefined, randomBytes(32))
  const mac = new Library('', undefined, randomBytes(32), 'desktop')
  const pkg = (path: string, text: string) => ({
    kind: 'codex-skill' as const,
    files: [skill],
    scripts: [path],
    sources: [{ path, text }],
  })
  const js = pkg('scripts/a.js', 'function run(input){return input}')
  const preview = await web.previewCodex(js)
  expect(preview.tools).toMatchObject([{ implementation: { kind: 'codex', path: 'scripts/a.js' } }])
  expect((await web.previewCodex(pkg('scripts/a.js', 'function run(){return 1}'))).digest).not.toBe(preview.digest)
  for (const path of ['scripts/a.sh', 'scripts/a.py']) {
    const raw = JSON.stringify(pkg(path, 'echo hello'))
    await expect(web.previewLocal(raw)).rejects.toThrow('INVALID_CODEX_SKILL')
    expect((await mac.previewLocal(raw)).tools).toHaveLength(1)
  }
  for (const bad of [
    pkg('scripts/../a.js', 'noop'),
    pkg('scripts/a.js', 'x'.repeat(65537)),
    { ...js, scripts: [] },
    { ...js, sources: [...js.sources, ...js.sources] },
  ])
    await expect(web.previewCodex(bad)).rejects.toThrow('INVALID_CODEX_SKILL')
})

test('同一批预览最多 128 项，校验会话与重复选择，确认后不能重放', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aria-many-'))
  try {
    const key = randomBytes(32)
    const lib = new Library(home, undefined, key)
    const stage = new ImportPreviews()
    const batch = 'cf0eddbc-8781-4f15-8a95-48453d26069e'
    const digests: string[] = []
    for (let index = 0; index <= 128; index++) {
      const raw = pack([{ ...skill, text: skill.text.replace('poem-check', 'item-' + index) }])
      const preview = await lib.previewLocal(raw)
      const add = () => stage.add('main', 'first', preview, raw, batch)
      if (index === 128) expect(add).toThrow('PLUGIN_TOO_LARGE')
      else {
        add()
        digests.push(preview.digest)
      }
    }
    const body = { batch, digests, confirm: true, enable: true }
    expect(() => stage.take('main', 'second', body)).toThrow('PLUGIN_PREVIEW_EXPIRED')
    expect(() => stage.take('main', 'first', { ...body, digests: [digests[0], digests[0]] })).toThrow(
      'PLUGIN_PREVIEW_EXPIRED',
    )
    const selection = stage.take('main', 'first', body)!
    expect(() => stage.take('main', 'first', body)).toThrow('PLUGIN_PREVIEW_EXPIRED')
    await lib.installBatch('main', selection.items, selection.enable)
    const reloaded = new Library(home, undefined, key)
    await reloaded.load()
    expect(reloaded.skills('main')).toHaveLength(128)
    expect(reloaded.skills('life')).toHaveLength(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
