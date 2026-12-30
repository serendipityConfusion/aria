import { protect } from '../platform/sealed.js'
import { fingerprint } from '../platform/hash.js'
import { test, expect } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { Library } from './client.js'
import { validateArtifact } from './format.js'
import { loadCatalog } from '../modules/plugins/internal/catalog.js'
import { matchesVersion, DependencyResolver } from '../modules/plugins/internal/dependencies.js'
import { registerPlugins } from '../modules/plugins/internal/registries.js'
import { reusable } from '../modules/plugins/internal/local-tools.js'

const schema = { type: 'object', additionalProperties: false, properties: {}, required: [] }
const contract = {
  description: '查询',
  permissionReason: '本机计算',
  inputSchema: schema,
  outputSchema: schema,
  implementation: { kind: 'script', path: 'scripts/get.js' },
}
const skill = (id: string, extra: object = {}) => ({
  id,
  name: id,
  description: '本机诊断测试',
  instructions: 'skills/test.md',
  ...extra,
})
function pack(id: string, withTool: boolean, skills: object[] = [], extra: object = {}) {
  const tool = id + '.get'
  const manifest = {
    schemaVersion: 2,
    id,
    version: '1.2.3',
    ...(skills.length ? { skills } : {}),
    ...(withTool
      ? {
          tools: [{ id: tool, permission: tool, target: 'server', effect: 'read', egress: { kind: 'none' } }],
          exports: [tool],
        }
      : {}),
    ...extra,
  }
  return {
    files: [
      { path: 'manifest.yaml', text: JSON.stringify(manifest) },
      ...(skills.length ? [{ path: 'skills/test.md', text: '检查测试数据' }] : []),
      ...(withTool
        ? [
            { path: 'tools/' + tool + '.json', text: JSON.stringify(contract) },
            { path: 'scripts/get.js', text: 'function run(){return {}}' },
          ]
        : []),
    ],
  }
}
const dep = (tool: string, range = '^1.0.0', optional = false) => ({ tool, range, optional })
const read = async (pkg: ReturnType<typeof pack>) => (await validateArtifact('plugin', pkg, true)).plugin!
const assistant = { assistantId: 'main', userId: 'owner' }

test('工具独立注册、同包技能复用与不可变快照，拒绝同名覆盖', async () => {
  const p = await read(
    pack(
      'local',
      true,
      ['a', 'b'].map((id) => skill('local.' + id, { tools: ['local.get'] })),
    ),
  )
  const registry = registerPlugins([p], () => true)
  expect(registry.skills.all().map((s) => s.toolIds)).toEqual([['local.get'], ['local.get']])
  expect(registry.tools.all()).toHaveLength(1)
  expect(registry.tools.get('get')).toBeUndefined()
  expect(Object.isFrozen(registry.tools.get('local.get')?.tool.inputSchema)).toBe(true)
  expect(Object.isFrozen(registry.skills.all()[0]?.toolIds)).toBe(true)
  expect(() => registerPlugins([p, { ...p, digest: 'other' }], () => true)).toThrow('DUPLICATE_PLUGIN')
  expect(() => registerPlugins([p], () => false)).toThrow('UNSUPPORTED_TOOL')
  expect([...reusable]).toEqual([
    'clock.now',
    'files.search',
    'files.read',
    'reports.read',
    'reports.search',
    'calendar.free_busy',
    'calendar.create',
  ])
  const pure = await read(pack('only', true))
  expect(registerPlugins([pure], () => true).tools.all()).toHaveLength(1)
})
test('新协议仅限离线包，拒绝空包、越界导出、无效版本与重复引用', async () => {
  const required = dep('other.get')
  for (const pkg of [
    pack('foo', false),
    pack('foo', true, [], { exports: ['bar.get'] }),
    pack('foo', true, [], { exports: ['foo.other'] }),
    pack('foo', false, [skill('foo.a', { tools: ['clock.now'] })]),
    ...[
      [required, required],
      [dep('foo.get')],
      [dep('other.get', '*')],
      [dep('other.get', '1.0.0-beta')],
      [{ ...required, optional: 'yes' }],
    ].map((dependencies) => pack('foo', false, [skill('foo.a', { dependencies })])),
    pack('foo', false, [skill('foo.a', { dependencies: [required] })], { schemaVersion: 1 }),
  ])
    await expect(read(pkg)).rejects.toThrow()
  await expect(validateArtifact('plugin', pack('foo', false, [skill('foo.a')]))).rejects.toThrow()
})
test('只按稳定版完整三段比较，0.x 和补丁范围有上界', () => {
  for (const [v, r, ok] of [
    ['1.10.0', '^1.9.9', true],
    ['1.1.9', '^1.2.0', false],
    ['1.2.4', '1.2.3', false],
    ['2.0.0', '^1.2.3', false],
    ['0.2.4', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['0.0.4', '^0.0.3', false],
    ['1.3.0', '~1.2.0', false],
    ['1.2.9', '~1.2.0', true],
  ] as const)
    expect(matchesVersion(v, r)).toBe(ok)
})
test('循环路径、私有工具、缺少导出目标和同名不同来源可区分', async () => {
  const mixed = (id: string, next: string) =>
    read(pack(id, true, [skill(id + '.ask', { dependencies: [dep(next + '.get')] })]))
  const a = await mixed('a', 'b'),
    b = await mixed('b', 'c'),
    c = await mixed('c', 'a')
  const hidden = await read(pack('hidden', true, [], { exports: [] }))
  const resolver = new DependencyResolver([a, b, c, hidden].map((plugin) => ({ plugin, active: true })))
  expect(resolver.inspect(a).references).toMatchObject([{ status: 'cycle', cycle: ['a', 'b', 'c', 'a'] }])
  const candidate = await read(
    pack('check', false, [
      skill('check.ask', { dependencies: [dep('hidden.get'), dep('a.other'), dep('absent.get')] }),
    ]),
  )
  expect(resolver.inspect(candidate).references.map((r) => r.status)).toEqual(['private', 'missing', 'missing'])
})
test('只读预览、按助手和活动版本重算；必需引用不能执行，可选缺失只降级，重启和续接不绕过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-deps-'))
  const key = randomBytes(32)
  const open = () => new Library(dir, undefined, key, 'desktop')
  const lib = open()
  const raw = JSON.stringify(
    pack('consumer', false, [
      skill('consumer.required', { dependencies: [dep('source.get')] }),
      skill('consumer.optional', { dependencies: [dep('source.get', '~1.2.0', true)] }),
      skill('consumer.plain'),
    ]),
  )
  const install = async (raw: string) => {
    const { digest } = await lib.previewLocal(raw)
    await lib.installLocal('main', raw, digest)
    return digest
  }
  try {
    await expect(new Library(dir, undefined, key).previewLocal(raw)).rejects.toThrow()
    const one = await install(JSON.stringify(pack('source', true)))
    const before = await readFile(join(dir, 'library.json'))
    expect((await lib.previewLocal(raw)).diagnostics?.references[0]?.status).toBe('disabled')
    expect(await readFile(join(dir, 'library.json'))).toEqual(before)
    const consumer = await install(raw)
    const status = (library: Library, assistant = 'main') =>
      library.panel(assistant).installed.find((p) => p.digest === consumer)?.diagnostics?.references[0]?.status
    await lib.change('main', { kind: 'enable', digest: consumer })
    await lib.change('main', { kind: 'enable', digest: one })
    expect(status(lib)).toBe('restricted')
    expect(lib.panel('main').installed.find((p) => p.digest === one)?.dependents).toEqual(['consumer.required'])
    await expect(lib.change('main', { kind: 'disable', digest: one })).rejects.toThrow('STALE_REVISION')
    await expect(lib.change('main', { kind: 'disable', digest: one, dependents: [] })).rejects.toThrow('STALE_REVISION')
    expect(status(lib)).toBe('restricted')
    expect(status(lib, 'life')).toBe('disabled')
    const next = await install(JSON.stringify(pack('source', true, [], { version: '2.0.0' })))
    await lib.change('main', { kind: 'enable', digest: next })
    expect(status(lib)).toBe('version')
    const restarted = open()
    await restarted.load()
    expect(status(restarted)).toBe('version')
    const activation = (library: Library, id = 'main') => library.skills(id).find((p) => p.id === 'source')?.activation
    expect(activation(lib)).toBeTruthy()
    expect(activation(restarted)).toBe(activation(lib))
    await restarted.change('life', { kind: 'enable', digest: next })
    expect(activation(restarted, 'life')).not.toBe(activation(lib))
    expect(activation(restarted)).toBe(activation(lib))
    const catalog = await loadCatalog('../../plugins', assistant, [], undefined, undefined, undefined, restarted.skills)
    for (const version of [undefined, '1.2.3']) {
      expect(
        await catalog.load({ assistant, skillId: 'consumer.required', ...(version ? { version } : {}) }),
      ).toMatchObject({ ok: false })
    }
    expect(await catalog.load({ assistant, skillId: 'consumer.optional' })).toMatchObject({
      ok: true,
      skill: { tools: [] },
    })
    expect((await catalog.textSkills(assistant)).map((s) => s.id)).toEqual(['consumer.optional', 'consumer.plain'])
    expect(await catalog.search({ assistant, query: 'consumer.required' })).toMatchObject({ hits: [] })
    await restarted.change('main', { kind: 'disable', digest: next })
    expect(status(restarted)).toBe('disabled')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同包工具任一停用时 v2 必需集合整体不可用，v1 仍按可用子集筛选', async () => {
  const plugin = await read(pack('local', true, [skill('local.main', { tools: ['local.get'] })]))
  const tools = [...plugin.tools, { ...plugin.tools[0]!, id: 'local.second', permission: 'local.second' }]
  const skills = [{ ...plugin.skills[0]!, toolIds: tools.map((t) => t.id) }]
  const { exports: published, ...legacy } = { ...plugin, tools, skills }
  const load = (v2: boolean) =>
    loadCatalog(
      '../../plugins',
      assistant,
      [],
      undefined,
      undefined,
      async () => ['local.get'],
      () => [v2 ? { ...legacy, exports: published! } : legacy],
    )
  const request = { assistant, skillId: 'local.main' }
  expect(await (await load(true)).load(request)).toEqual({ ok: false, code: 'DISABLED' })
  expect(await (await load(false)).load(request)).toMatchObject({
    ok: true,
    skill: { tools: [{ id: 'local.second' }] },
  })
})

test('混合包可选引用仅保留本包实现，外包同名工具不会替代或进入模型', async () => {
  const source = await read(pack('source', true))
  const local = await read(
    pack('local', true, [
      skill('local.ready', {
        keywords: ['本机诊断测试'],
        tools: ['local.get'],
        dependencies: [dep('source.get', '^1.0.0', true)],
      }),
      skill('local.blocked', { keywords: ['本机诊断测试'], tools: ['local.get'], dependencies: [dep('source.get')] }),
    ]),
  )
  const catalog = await loadCatalog('../../plugins', assistant, [], undefined, undefined, undefined, () => [
    source,
    local,
  ])
  const result = await catalog.load({ assistant, skillId: 'local.ready' })
  expect(result.ok && result.skill.tools.map((t) => t.id)).toEqual(['local.get'])
  expect(result.ok && result.skill.toolVersions).toEqual({ 'local.get': '1.2.3' })
  expect(await catalog.load({ assistant, skillId: 'local.blocked' })).toMatchObject({ ok: false })
  expect(await catalog.textSkills(assistant)).toEqual([])
  expect(catalog.installedTools(assistant)).toEqual([])
  expect(await catalog.search({ assistant, query: '本机诊断测试' })).toMatchObject({ hits: [{ id: 'local.ready' }] })
})

test('循环检查用预览候选版本替代旧版，不经过私有或版本不匹配的边', async () => {
  const provider = await read(pack('provider', true, [skill('provider.ask', { dependencies: [dep('local.get')] })]))
  const candidate = (extra: object) =>
    read(pack('local', true, [skill('local.ask', { dependencies: [dep('provider.get')] })], extra))
  const old = await candidate({})
  const resolver = new DependencyResolver([provider, old].map((plugin) => ({ plugin, active: true })))
  expect(resolver.inspect(old).references[0]?.status).toBe('cycle')
  for (const extra of [{ version: '2.0.0' }, { exports: [] }]) {
    expect(resolver.inspect(await candidate(extra)).references[0]?.status).toBe('restricted')
  }
  expect(resolver.inspect(old).references[0]?.status).toBe('cycle')
})

test('直连按当前助手解析 v2 外部导出，绑定双方摘要，不使用历史提供方', async () => {
  const provider = await read(pack('source', true))
  const consumer = await read(
    pack(
      'buyer',
      false,
      [
        skill('buyer.required', { dependencies: [dep('source.get')] }),
        skill('buyer.optional', { dependencies: [dep('source.get', '^1.0.0', true)] }),
      ],
      { version: '1.0.0' },
    ),
  )
  let active = [provider, consumer]
  let off: string[] = []
  const catalog = await loadCatalog(
    '../../plugins',
    assistant,
    [],
    () => true,
    ['main', 'life'],
    async () => off,
    (id, version) => (id === 'life' || version ? [consumer] : active),
    true,
  )
  const req = { assistant, skillId: 'buyer.required', version: '1.0.0' }
  const query = { assistant, query: 'buyer.required' }
  expect(await catalog.search(query)).toMatchObject({ hits: [{ id: 'buyer.required' }] })
  expect(await catalog.search({ ...query, eligible: async () => false })).toMatchObject({ hits: [] })
  const first = await catalog.load(req)
  expect(first).toMatchObject({
    ok: true,
    skill: { tools: [{ id: 'source.get' }], toolVersions: { 'source.get': '1.2.3' } },
  })
  expect(await catalog.load({ ...req, assistant: { ...assistant, assistantId: 'life' } })).toMatchObject({ ok: false })
  expect(await catalog.textSkills(assistant)).toEqual([])
  for (const id of ['source', 'source.get', 'buyer']) {
    off = [id]
    expect(await catalog.load(req)).toMatchObject({ ok: false })
  }
  off = []
  for (const replacement of [[], [{ ...provider, exports: [] }], [{ ...provider, version: '2.0.0' }]]) {
    active = [consumer, ...replacement]
    expect(await catalog.load(req)).toMatchObject({ ok: false })
    expect(await catalog.load({ ...req, skillId: 'buyer.optional' })).toMatchObject({ ok: true, skill: { tools: [] } })
  }
  active = [consumer, { ...provider, digest: 'different' }]
  const second = await catalog.load(req)
  expect(first.ok && first.skill.binding).toBeTruthy()
  expect(second.ok && second.skill.binding).not.toEqual(first.ok && first.skill.binding)
  active = [consumer, provider, { ...provider, digest: 'conflict' }]
  await expect(catalog.load(req)).rejects.toThrow('DUPLICATE_PLUGIN')
})

test('已退役的本机工具不再加载，也不影响其他包；损坏的记录仍拒绝读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-incompatible-'))
  try {
    const key = randomBytes(32)
    const open = () => new Library(dir, undefined, key, 'desktop')
    const lib = open()
    const raw = JSON.stringify(pack('usable', true))
    const current = await lib.previewLocal(raw)
    await lib.installLocal('main', raw, current.digest)
    await lib.change('main', { kind: 'enable', digest: current.digest })
    const file = join(dir, 'library.json')
    const state = JSON.parse(await readFile(file, 'utf8'))
    const old = pack('retired', true)
    old.files[1]!.text = JSON.stringify({ ...contract, implementation: { kind: 'cli', program: 'git' } })
    old.files.pop()
    const digest = fingerprint(old)
    const installedAt = new Date().toISOString()
    const record = { digest, installedAt, package: protect(key, digest + ':' + installedAt, JSON.stringify(old)) }
    state.local.push(record)
    state.active.main.push(digest)
    await writeFile(file, JSON.stringify(state))
    const restored = open()
    await restored.load()
    expect(restored.panel('main')).toMatchObject({ damaged: false, incompatibleLocal: 1 })
    expect(restored.skills('main').map((p) => p.id)).toEqual(['usable'])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(state)
    record.package.sealed = ''
    await writeFile(file, JSON.stringify(state))
    await restored.load()
    expect(restored.panel('main').damaged).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
