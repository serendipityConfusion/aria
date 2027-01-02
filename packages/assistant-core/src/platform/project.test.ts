import { fitsWriteBudget, projectTextBudget } from './file-budget.js'
import {
  conflictingProjectActions,
  projectIntent,
  asksWritePreview,
  requestsFileWrite,
  projectConstraints,
  projectRequest,
} from './file-write-request.js'
import { expect, test } from 'vitest'
import {
  chainedCheck,
  repeatedCommand,
  planDependencies,
  repeatedCycle,
  projectStatus,
  commandPause,
  unknownCommand,
  patchText,
  projectContext,
  projectDirectory,
} from './project.js'

test('命令跨计划去重，修改后允许重测', () => {
  const shell = { id: 's', task: 't', body: { kind: 'shell', command: 'make test', result: '退出码 2' } } as const
  expect(
    repeatedCommand([{ ...shell, body: { kind: 'plan', steps: ['测试'], completed: 0 } }, shell], ' make  test '),
  ).toBe(true)
  expect(repeatedCommand([shell], 'make build')).toBe(false)
  expect(repeatedCommand([{ ...shell, body: { kind: 'undo' } }, shell], 'make test')).toBe(false)
})

test('patch preserves literal replacements, rejects ambiguous and unread text', () => {
  expect(patchText('A\r\nB\r\n', 'B', '$&')).toBe('A\r\n$&\r\n')
  expect(patchText('aaa', 'aa', 'x')).toBeUndefined()
  expect(patchText(undefined, 'a', 'b')).toBeUndefined()
  const large = '界'.repeat(22000)
  expect(patchText('abc', 'a', large)).toBe(large + 'bc')
  expect(patchText(large + '旧值', '旧值', '新值')).toBe(large + '新值')
  expect(patchText('abc', 'abc', '')).toBeUndefined()
  expect(patchText('abc', 'x', '')).toBeUndefined()
})
test('recent context preserves exit status, diagnostics and latest plan', () => {
  const context = projectContext(
    [
      { id: 'a', task: 't', body: { kind: 'plan', steps: ['测试'], completed: 0 } },
      {
        id: 'b',
        task: 't',
        body: { kind: 'shell', command: 'make test', result: '退出码 1\n' + 'a'.repeat(10000) + 'ERROR' },
      },
    ],
    300,
  )
  expect(context).toContain('退出码 1')
  expect(context).toContain('ERROR')
  expect(context).toContain('测试')
  expect(context.length).toBeLessThan(600)
})
test('project only runs against one active directory', () => {
  const directory = { rootId: 'x', identity: 'id', alias: 'test', path: '' }
  expect(projectDirectory({ state: 'revoked', version: 1, directories: [directory] })).toBeUndefined()
  expect(projectDirectory({ state: 'selected', version: 1, directories: [directory, directory] })).toBeUndefined()
})

test('development verbs respect read-only and separate verification restrictions', () => {
  expect(requestsFileWrite('按照你的建议，直接帮我实现一下。')).toBe(true)
  expect(requestsFileWrite('修复测试失败')).toBe(true)
  expect(requestsFileWrite('只分析，不要修复项目问题')).toBe(false)
  expect(requestsFileWrite('如何修复报错')).toBe(false)
  for (const command of ['请运行 make test', 'pnpm -r test', 'mvn compile', './gradlew test', 'cargo test --locked'])
    expect(projectIntent(command).run).toBe(true)
  expect(projectIntent('帮我写一份周报').run).toBe(false)
  expect(projectIntent('修复代码，不要运行测试').run).toBe(false)
})

test.each([
  '创建一个自动写入日志的插件',
  '创建一个插件，可以写入日志文件',
  '创建插件，用于保存为 data.json',
  '创建一个插件，禁止导出插件包',
  '帮我做个保存为 report.json 的插件',
  '创建一个整理会议记录的插件，不要保存',
  '创建一个插件，用于写入日志和运行测试',
  '开发一个修复项目测试失败的插件',
  '创建插件，只预览，不要保存为 notes.json',
  '创建一个读取 notes.json 的插件',
  'Build an Aria plugin to run npm test',
  '解释一下 make test 为什么失败',
  '只分析修改文件 app.ts 后的报错，涉及 pnpm test',
  '请列出修复测试失败的方案，等我确认',
  '先给我计划：修改 app.ts，然后运行 make test',
  '只规划，不要动代码。运行 make test 并修复失败',
  '不要执行 make test，也别修改文件',
  'Explain how to edit app.ts and run npm test',
  'Plan only: fix the bug and run make test',
  'What does make test do?',
  '不要修改代码，也不要运行命令',
])('analysis or planning cannot grant writes or commands: %s', (text) => {
  expect(requestsFileWrite(text)).toBe(false)
  expect(projectIntent(text).run).toBe(false)
})

test.each([
  '只测试，报告修复代码后的结果',
  '只运行 make test，失败时给出修改文件的建议',
  '仅编译，不要改动项目',
  '运行测试，不修复测试失败',
  'Run tests only, do not edit app.ts',
])('verification does not authorize repair: %s', (text) => {
  expect(requestsFileWrite(text)).toBe(false)
  expect(projectIntent(text).run).toBe(true)
})

test('continuation respects a narrower instruction and never inherits another task or model output', () => {
  const messages = [
    { role: 'user', seq: 1, content: '修复测试失败' },
    { role: 'user', seq: 2, content: '只运行 make test' },
    { role: 'assistant', seq: 3, content: '修改文件' },
    { role: 'user', seq: 4, content: '继续' },
  ]
  expect(projectRequest('继续', messages, 1, 5)).toBe('只运行 make test')
  expect(projectRequest('继续', messages, 4, 5)).toBe('')
  expect(projectRequest('继续', messages, 1, 2)).toBe('修复测试失败')
})

test.each([
  ['创建一个提取会议记录的插件，保存为 notes.json', 'modify', true, false],
  ['创建一个插件并保存插件包', 'modify', true, false],
  ['创建插件，直接保存', 'modify', true, false],
  ['创建插件，写入文件', 'modify', true, false],
  ['开发一个修复代码的插件，保存插件包', 'modify', true, false],
  ['创建一个自动写入日志的插件并保存', 'modify', true, false],
  ['Build an Aria plugin and save it as notes.json', 'modify', true, false],
  ['解释 make test', 'explain', false, false],
  ['只规划如何修复测试失败', 'plan', false, false],
  ['不要修改代码，只运行 make test', 'verify', false, true],
  ['只测试，不要运行任何命令', 'explain', false, false],
  ['修复项目代码问题并运行测试', 'modify', true, true],
  ['修改 app.ts，但不要运行测试', 'modify', true, false],
  ['写入前先确认，修改文件 说明.md：新正文', 'modify', true, false],
])('separates task intent from authority: %s', (text, mode, write, run) => {
  expect(projectIntent(text)).toEqual({ mode, write, run })
})

test('指定创建插件后，补充的功能描述不触发文件写入或运行命令', () => {
  expect(projectConstraints('自动写入日志文件并运行 make test', 'modify', 'plugin.create')).toEqual({
    mode: 'explain',
    write: false,
    run: false,
  })
  expect(projectConstraints('保存为 notes.json', 'modify', 'plugin.create').write).toBe(true)
  expect(projectConstraints('保存为 notes.json', 'verify', 'plugin.create').write).toBe(false)
})

test.each([
  ['只运行测试，失败后直接修复项目代码', true],
  ['不要运行命令，但要运行 make test', true],
  ['只分析，直接修改文件', true],
  ['只测试，不要修复失败', false],
  ['修改 app.ts，但不要运行测试', false],
  ['只解释 make test，给出修改建议', false],
  ['运行测试，失败后修改代码', false],
  ['写入前先确认，修改文件 说明.md：新正文', false],
])('conflicting directives: %s', (text, expected) => expect(conflictingProjectActions(text)).toBe(expected))

test('only a verified exit code permits more project commands', () => {
  const pause = (result?: string) =>
    commandPause([{ id: 'one', task: 't', body: { kind: 'shell', command: 'make test', ...(result && { result }) } }])
  expect(pause()).toBe(unknownCommand)
  expect(pause('命令未执行或已被拒绝，请停止重试')).toBe(unknownCommand)
  expect(pause('已取消，命令未执行')).toBe('已取消，命令未执行')
  expect(pause('已停止，命令取消、超时或输出过多\n退出码 0')).toContain('已停止')
  expect(pause('退出码 1\nFAIL')).toBeUndefined()
})

const edit = {
  id: 'edit',
  task: 't',
  body: { kind: 'write', name: 'src.ts', preview: { mode: 'create', before: null, after: 'private' } },
} as const
function shell(command: string, result = '退出码 0') {
  return { id: command, task: 't', body: { kind: 'shell' as const, command, result, completedAt: 123 } }
}
test('current verification follows sequence, not tool text or an older passing run', () => {
  const pass = shell('make test')
  const failed = shell('pnpm test', '退出码 1\n退出码 0\nprivate')
  const report = projectStatus([failed, edit, pass], 't')
  expect(report.lastCheck).toMatchObject({ state: 'failed', exitCode: 1, completedAt: 123, check: 'test' })
  expect(report.commands[1]?.stale).toBe(true)
  expect(JSON.stringify(report)).not.toContain('private')
  expect(projectStatus([edit, pass], 't').needsCheck).toBe(true)
  expect(projectStatus([pass, edit], 't').needsCheck).toBe(false)
  expect(projectStatus([pass, edit], 'other').lastCheck).toBeUndefined()
})
test('non-verification commands cannot clear pending changes or hide a failure', () => {
  const misc = [
    'ls',
    'echo test',
    'make test && true',
    'cargo test --no-run',
    'pytest --collect-only',
    'mvn package -DskipTests',
  ].map((c) => shell(c))
  expect(projectStatus([...misc, edit], 't').needsCheck).toBe(true)
  const report = projectStatus([...misc, shell('make test', '退出码 2'), edit], 't')
  expect(report.commands).toHaveLength(5)
  expect(report.lastCheck?.state).toBe('failed')
  expect(projectStatus([shell('make build'), edit], 't').lastCheck?.check).toBe('build')
})

test('a successful build cannot hide a failing test, rerunning the same check clears it', () => {
  const failed = shell('pnpm test', '退出码 2')
  const built = shell('pnpm build')
  expect(projectStatus([built, failed, edit], 't').failedCheck?.command).toBe('pnpm test')
  expect(projectStatus([shell('pnpm test'), built, failed, edit], 't').failedCheck).toBeUndefined()
  expect(projectStatus([edit, built, failed], 't').failedCheck).toBeUndefined()
})

test('explicit mode caps user intent without granting additional project actions', () => {
  const request = '修复项目测试失败并运行 make test'
  for (const mode of ['plan', 'explain'] as const)
    expect(projectConstraints(request, mode)).toEqual({ mode, write: false, run: false })
  expect(projectConstraints(request, 'verify')).toEqual({ mode: 'verify', write: false, run: true })
  expect(projectConstraints('修复项目代码', 'verify').run).toBe(false)
  expect(projectConstraints('不要运行测试，修复项目代码', 'modify')).toMatchObject({ write: true, run: false })
  expect(projectConstraints('只解释 make test', 'modify')).toMatchObject({ write: false, run: false })
  expect(projectConstraints('继续', 'modify')).toMatchObject({ write: false, run: false })
  expect(projectConstraints(request, 'auto')).toMatchObject({ write: false, run: false })
})

test.each([
  '修改文件 说明.md：写入前先确认',
  '修改文件 a.ts: 先让我确认',
  '修改文件 a.ts\n先给我预览',
  'edit a.ts: preview first',
])('preview covers the whole request: %s', (text) => {
  expect(asksWritePreview(text)).toBe(true)
  expect(projectConstraints(text)).toMatchObject({ write: false, run: false })
})
test.each(['能否告诉我 make test 的工作原理？', '仅检查代码里是否提到 npm test', '评估修复这个 bug 的风险'])(
  'questions never offer execution: %s',
  (text) => {
    expect(projectIntent(text)).toMatchObject({ write: false, run: false })
    expect(projectConstraints(text, 'modify')).toMatchObject({ write: false, run: false })
  },
)

test('explicit modes support editing a named target and explaining a test result', () => {
  expect(projectConstraints('把 app.txt 修改为单行 port=8080，保留末尾换行，不要运行命令', 'modify')).toMatchObject({
    write: true,
    run: false,
  })
  expect(projectConstraints('只运行 make test，说明失败原因，不修改代码', 'verify')).toMatchObject({
    write: false,
    run: true,
  })
})

test('undo references only the original call and invalidates earlier verification', () => {
  const report = projectStatus(
    [{ id: 'undo', task: 't', body: { kind: 'undo', callId: 'original' } }, shell('pnpm test')],
    't',
  )
  expect(report.undoneCalls).toEqual(['original'])
  expect(report.changes).toEqual([])
  expect(report.lastCheck?.stale).toBe(true)
})

test('验证命令不能混入其他命令并隐藏退出码', () => {
  for (const command of [
    'od -c app.txt && make test; echo "$?"',
    'make build; echo ok',
    'make  test | tail',
    'make test 2>&1 || true',
    '(make test)',
  ])
    expect(chainedCheck(command)).toBe(true)
  for (const command of ['make test', 'pnpm run build', 'echo "make test"', 'ls | head'])
    expect(chainedCheck(command)).toBe(false)
})

test('scratch previews are local, single-use, scope-bound and superseded even by a failed run', async () => {
  const { testDatabase } = await import('./testing.js')
  const { ProjectLog } = await import('./project.js')
  const db = await testDatabase()
  try {
    await db.sql().query('CREATE TABLE conversations(conversation_id text PRIMARY KEY)')
    await db.sql().query("INSERT INTO conversations VALUES('thread')")
    const sent: unknown[] = []
    const log = new ProjectLog(db, Buffer.alloc(32), async (request) => {
      sent.push(request)
      return 'ok'
    })
    await log.init()
    const files = {
      state: 'selected' as const,
      version: 1,
      directories: [{ rootId: 'x', identity: 'id', alias: 'test', path: '' }],
    }
    const changes = [
      { name: 'a', before: 'private original', after: 'private update' },
      { name: 'b', before: null, after: 'new' },
    ]
    const add = (items = changes, expires = Date.now() + 60000) =>
      log.add('thread', 1, 'task', 'model', { kind: 'batch', applied: false, changes: items, skipped: 0, expires })
    const first = await add()
    await add([])
    await expect(log.batch('thread', files, 'task', first, 'apply', ['a'])).rejects.toThrow('NOT_FOUND')
    const expired = await add(changes, Date.now() - 1)
    await expect(log.batch('thread', files, 'task', expired, 'apply', ['a'])).rejects.toThrow('STALE_REVISION')
    const id = await add()
    const receipt = await log.add('thread', 1, 'task', 'model', {
      kind: 'shellLog',
      output: 'private stdout',
      truncated: false,
      exitCode: 2,
      timedOut: false,
    })
    expect((await log.receipt('thread', 1, 'task', receipt)).output).toBe('private stdout')
    const status = await log.status('thread', 1, 'task')
    expect(status.runSummary?.failures).toBe(1)
    expect(JSON.stringify(status)).not.toContain('private')
    expect(projectContext((await log.recovery('thread', 1, 'task', 'model')).log)).not.toContain('private')
    expect(JSON.stringify((await db.sql().query('SELECT payload FROM desktop_project')).rows)).not.toContain('private')
    await expect(log.batch('thread', { ...files, version: 2 }, 'task', id, 'preview', [])).rejects.toThrow()
    await expect(log.batch('thread', files, 'different', id, 'apply', ['a'])).rejects.toThrow()
    for (const names of [[], ['a', 'a'], ['not-in-preview']])
      await expect(log.batch('thread', files, 'task', id, 'apply', names)).rejects.toThrow()
    expect(sent).toEqual([])
    const written = await log.batch('thread', files, 'task', id, 'apply', ['a'])
    expect(sent).toMatchObject([{ kind: 'publishScratch', changes: [changes[0]] }])
    await expect(log.batch('thread', files, 'task', id, 'apply', ['a'])).rejects.toThrow()
    if (!('batches' in written) || !written.batches?.[0]) throw Error('missing snapshot')
    const undone = await log.batch('thread', files, 'task', written.batches[0].id, 'undo', ['a'])
    expect(sent[1]).toMatchObject({ changes: [{ name: 'a', before: 'private update', after: 'private original' }] })
    expect(undone).not.toHaveProperty('batches')
    const partial = await add([{ name: 'a', before: 'a\nb\nc', after: 'A\nb\nC' }])
    await expect(
      log.batch('thread', files, 'task', partial, 'apply', ['a'], [{ name: 'a', ids: [2] }]),
    ).rejects.toThrow('INVALID_MESSAGE')
    await log.batch('thread', files, 'task', partial, 'apply', ['a'], [{ name: 'a', ids: [1] }])
    expect(sent[2]).toMatchObject({ changes: [{ name: 'a', before: 'a\nb\nc', after: 'a\nb\nC' }] })
    await log.add('thread', 1, 'task', 'model', {
      kind: 'write',
      name: 'a',
      preview: { mode: 'replace', before: 'a\nb\nC', after: 'final' },
    })
    const checkpoint = await log.checkpoint('thread', 1, 'task')
    expect(checkpoint).toEqual([{ name: 'a', before: 'a\nb\nc', after: 'final' }])
    await log.rollback('thread', 1, 'task', files.directories[0]!, checkpoint)
    expect(sent[3]).toMatchObject({ changes: [{ name: 'a', before: 'final', after: 'a\nb\nc' }] })
    expect(await log.checkpoint('thread', 1, 'task')).toEqual([])
    await log.add('thread', 1, 'task', 'model', {
      kind: 'write',
      name: 'b',
      preview: { mode: 'replace', before: 'a', after: 'b' },
    })
    await log.add('thread', 1, 'task', 'model', {
      kind: 'write',
      name: 'b',
      preview: { mode: 'replace', before: 'external', after: 'final' },
    })
    await expect(log.checkpoint('thread', 1, 'task')).rejects.toThrow('FILE_CHANGED')
  } finally {
    await db.close()
  }
})

test('automatic outlines reflect failure, edits and retests without replacing user steps', () => {
  const plan = {
    id: 'p',
    task: 't',
    body: {
      kind: 'plan' as const,
      steps: ['核对', '修改', '验证', '汇总'],
      completed: 0,
      automatic: { write: true, verify: true },
    },
  }
  const fail = { id: 'f', task: 't', body: { kind: 'shell' as const, command: 'make test', result: '退出码 1' } }
  const edit = {
    id: 'e',
    task: 't',
    body: { kind: 'write' as const, name: 'a', preview: { mode: 'create' as const, before: null, after: 'ok' } },
  }
  const pass = { ...fail, id: 'pass', body: { ...fail.body, result: '退出码 0' } }
  expect(projectStatus([fail, plan], 't').plan?.steps).toContain('重新验证 make test')
  expect(projectStatus([edit, fail, plan], 't').plan?.completed).toBe(2)
  expect(projectStatus([pass, edit, fail, plan], 't').plan?.completed).toBe(3)
  const guide = { id: 'g', task: 't', body: { kind: 'guidance' as const, note: '', steps: ['我指定的步骤'] } }
  expect(projectStatus([guide, fail, plan], 't').plan?.steps).toEqual(guide.body.steps)
})

test('plans permit independent branches, reject cycles and recognize repeated tool pairs', () => {
  expect(planDependencies([[], [], [1, 2]], 3)).toEqual([[], [], [1, 2]])
  for (const invalid of [[[1], []], [[], [2]], [[], [1, 1]], [[], [0]], ['a'], null])
    expect(() => planDependencies(invalid, 2)).toThrow()
  const a = { content: 'original', toolId: 'files.read', params: { relativePath: 'a' } }
  const b = { content: 'saved', toolId: 'files.write', params: { relativePath: 'a', content: 'new' } }
  expect(repeatedCycle([a, b, a, b], a)).toBe(true)
  expect(repeatedCycle([a, b, { ...a, content: 'updated' }, b], a)).toBe(false)
  expect(repeatedCycle([a, b, a, b], b)).toBe(false)
  expect(repeatedCycle([a, b, a, { ...b, params: { ...b.params, content: 'changed' } }], a)).toBe(false)
})

test('写入预算按 UTF-8 字节计算，追加包括原文，替换只计新内容', () => {
  const prefix = 'x'.repeat(projectTextBudget - 4)
  expect(fitsWriteBudget('🌊', prefix)).toBe(true)
  expect(fitsWriteBudget('🌊!', prefix)).toBe(false)
  expect(fitsWriteBudget('🌊!')).toBe(true)
})
