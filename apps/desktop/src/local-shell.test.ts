import { Library } from '@aria/assistant-core/distribution/client'
import { test, expect, vi } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID, randomBytes } from 'node:crypto'
import { createRuntime, owner } from '@aria/assistant-core'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import type { ProjectRequest } from '@aria/assistant-core/platform/project'
import { LocalShell, settings } from './local-shell.js'

test('Shell 目录权限绑定单一会话目录，换目录后不能执行旧卡', async () => {
  const bridge = vi.fn(async (_req: ProjectRequest) =>
    JSON.stringify({ stdout: '3', stderr: '', exitCode: 0, truncated: false }),
  )
  const shell = new LocalShell(bridge)
  const db = await testDatabase()
  const offered: string[][] = []
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      offered.push(tools?.map((t) => t.id) ?? [])
      const last = messages.at(-1)!
      if (last.role === 'tool') return { kind: 'finish', text: '结果 ' + JSON.parse(last.content).stdout }
      if (!tools?.some((t) => t.id === 'shell.read')) return { kind: 'finish', text: '不可用' }
      return {
        kind: 'call',
        toolId: 'shell.read',
        providerCallId: randomUUID(),
        params: { command: 'wc -l data', stdin: '' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', ['files'], {
    bindings: ['files.read', 'files.search'],
    installedSkills: (id) => shell.plugins(id),
    runPluginTool: shell.run,
    receiptKey: randomBytes(32),
  })
  try {
    await r.start()
    await db
      .sql()
      .query("UPDATE access_policies SET device_id='mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '项目' }),
      ])
    for (const action of ['absent', 'multiple', 'scope', 'deny', 'approve']) {
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      if (action !== 'absent')
        await db
          .sql()
          .query(
            "INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,device_id,root_id,directory,additional) VALUES($1,$2,$3,1,'mac','root',$4,$5)",
            [
              scope.conversationId,
              scope.userId,
              scope.assistantId,
              JSON.stringify({ identity: 'original', path: 'src' }),
              JSON.stringify(action === 'multiple' ? [{ rootId: 'root', identity: 'two', path: 'other' }] : []),
            ],
          )
      if (action === 'approve') await r.commands.submit(scope, randomUUID(), '/skill shell.run', undefined, 1)
      await r.commands.submit(
        scope,
        randomUUID(),
        action === 'approve' ? '统计 README.md 的行数' : 'CLI count 按行统计',
        undefined,
        action === 'absent' ? 0 : 1,
      )
      await r.idle()
      const snapshot = await r.queries.snapshot(scope)
      const card = snapshot.task?.permission
      expect(bridge).not.toHaveBeenCalled()
      if (['absent', 'multiple'].includes(action)) {
        expect(card).toBeFalsy()
        expect(offered.at(-1) ?? []).not.toContain('shell.read')
        continue
      }
      expect(card, JSON.stringify({ action, offered, task: snapshot.task })).toMatchObject({
        onceOnly: true,
        toolId: 'shell.read',
      })
      expect(offered.at(-1)).not.toContain('shell.network')
      const item = (await r.queries.list(owner)).find((i) => i.conversationId === scope.conversationId)
      expect(item?.attention).toBe('shell')
      expect(JSON.stringify(item)).not.toContain('wc -l data')
      expect(card!.resource).toContain('/bin/bash')
      expect(card!.resource).toContain('项目/src')
      expect(card!.arguments).toContain('data')
      const decide = (choice: 'once' | 'deny' = 'once') =>
        r.commands.decide(scope, {
          requestId: card!.requestId,
          revision: card!.revision,
          actionId: randomUUID(),
          choice,
        })
      if (action === 'deny') {
        await decide('deny')
        await r.idle()
        expect(bridge).not.toHaveBeenCalled()
        continue
      }
      if (action === 'scope')
        await db.sql().query('UPDATE access_directories SET version=2 WHERE conversation_id=$1', [scope.conversationId])
      if (action !== 'approve') {
        await expect(decide()).rejects.toThrow('STALE_REVISION')
        continue
      }
      await decide()
      await r.idle()
      expect(
        (await r.queries.list(owner)).find((i) => i.conversationId === scope.conversationId)?.attention,
      ).toBeUndefined()
      expect(bridge).toHaveBeenCalledTimes(1)
      expect(bridge.mock.calls[0]?.[0]).toMatchObject({
        kind: 'localShell',
        mode: 'read',
        command: 'wc -l data',
        directory: { rootId: 'root', identity: 'original', path: 'src' },
      })
      expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('结果 3')
    }
  } finally {
    await r.stop()
    await db.close()
  }
}, 30000)

test('Shell 自动选择、帮助、非零退出修正和连续调用都要独立审批，保留脱敏回执', async () => {
  const calls = [
    ['sort', '--help'],
    ['sort', '-bad'],
    ['sort', '-r'],
    ['wc', '-l'],
  ]
  const receipts = [
    ['usage: sort -r', '', 0],
    ['', 'bad option', 2],
    ['b\na\n', '', 0],
    ['2', '', 0],
  ]
  let n = 0
  const bridge = vi.fn(async (req: ProjectRequest) => {
    if (req.kind !== 'localShell') throw Error()
    const [stdout, stderr, exitCode] = receipts[n++]!
    return JSON.stringify({ stdout, stderr, exitCode, truncated: false })
  })
  const shell = new LocalShell(bridge)
  const db = await testDatabase()
  const seen: string[][] = []
  const evidence: unknown[] = []
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      seen.push(tools?.map((t) => t.id) ?? [])
      const last = messages.at(-1)!
      if (last.role === 'tool') evidence.push(JSON.parse(last.content))
      if (n === calls.length) return { kind: 'finish', text: '共 2 行' }
      const [name, arg] = calls[n]!
      return {
        kind: 'call',
        toolId: 'shell.isolated',
        providerCallId: randomUUID(),
        params: { command: name + ' ' + arg, stdin: n ? 'a\nb\n' : '' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: (id) => shell.plugins(id),
    runPluginTool: shell.run,
    receiptKey: randomBytes(32),
  })
  try {
    await r.start()
    for (const projectMode of ['plan', 'explain'] as const) {
      const only = { ...owner, conversationId: await r.commands.create(owner) }
      await r.commands.submit(only, randomUUID(), '用 Shell 排序', undefined, undefined, undefined, undefined, {
        projectMode,
      })
      await r.idle()
      expect(seen.at(-1)).toEqual([])
      expect((await r.queries.snapshot(only)).task?.permission).toBeFalsy()
    }
    const negative = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(negative, randomUUID(), '不要使用 CLI，只解释按行统计是什么意思。')
    await r.idle()
    expect(seen.flat()).not.toContain('shell.isolated')
    expect(bridge).not.toHaveBeenCalled()
    expect((await r.queries.snapshot(negative)).task?.permission).toBeFalsy()
    seen.length = 0
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, randomUUID(), '请用本机命令行先排序再统计行数')
    const ids: string[] = []
    for (const [i, [, arg]] of calls.entries()) {
      await r.idle()
      const s = await r.queries.snapshot(scope)
      const card = s.task?.permission
      expect(card, JSON.stringify({ seen, task: s.task, msg: s.messages.at(-1) })).toMatchObject({
        toolId: 'shell.isolated',
        onceOnly: true,
      })
      expect(card!.arguments).toContain(arg)
      expect(bridge).toHaveBeenCalledTimes(i)
      ids.push(card!.callId)
      await r.commands.decide(scope, {
        requestId: card!.requestId,
        revision: card!.revision,
        actionId: randomUUID(),
        choice: 'once',
      })
    }
    await r.idle()
    expect(seen).toHaveLength(5)
    for (const tools of seen) expect(tools).toEqual(['shell.isolated', 'shell.network'])
    expect(evidence[1]).toMatchObject({ exitCode: 2, stderr: 'bad option' })
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('共 2 行')
    const event = (await r.queries.snapshot(scope)).events.find(
      (e) => e.type === 'tool.result' && e.data.callId === ids[1],
    )
    expect(event?.data).toMatchObject({ exitCode: 2, summary: '命令失败 · 退出码 2' })
    expect(JSON.stringify(event)).not.toMatch(/bad option|-bad/)
    const trace = await r.queries.toolCall(scope, ids[1]!)
    expect(trace.status).toBe('failed')
    expect((await r.queries.toolCall(scope, ids[0]!)).params).toMatchObject({ 权限: 'isolated' })
    expect(trace.result).toMatchObject({ 退出码: 2, 错误输出字节: 10 })
    expect(JSON.stringify(trace)).not.toMatch(/bad option|-bad/)
  } finally {
    await r.stop()
    await db.close()
  }
}, 30000)

test('技能可声明 Shell 权限，预览不执行，停用技能后旧卡失效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-shell-'))
  const key = randomBytes(32)
  const bridge = vi.fn(async () =>
    JSON.stringify({
      stdout: '2',
      stderr: '',
      exitCode: 0,
      truncated: false,
    }),
  )
  const shell = new LocalShell(bridge)
  const lib = new Library(dir, undefined, key, 'desktop', (id) => shell.plugins(id))
  const raw = await readFile('examples/shell-skill.json', 'utf8')
  const db = await testDatabase()
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      const last = messages.at(-1)!
      if (last.role === 'tool') return { kind: 'finish', text: '行数 ' + JSON.parse(last.content).stdout }
      return {
        kind: 'call',
        toolId: 'shell.isolated',
        providerCallId: randomUUID(),
        params: { command: 'wc -l', stdin: 'a\nb\n' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: (id, v) => [...lib.skills(id, v), ...shell.plugins(id)],
    runPluginTool: shell.run,
    receiptKey: key,
  })
  try {
    const { digest, diagnostics } = await lib.previewLocal(raw)
    expect(diagnostics?.references[0]?.status).toBe('restricted')
    expect(bridge).not.toHaveBeenCalled()
    await r.start()
    await lib.installLocal('main', raw, digest)
    await lib.change('main', { kind: 'enable', digest })
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, randomUUID(), '核对文本行数 a\nb\n')
    await r.idle()
    const card = (await r.queries.snapshot(scope)).task?.permission
    expect(card).toMatchObject({ toolId: 'shell.isolated', onceOnly: true })
    expect(bridge).not.toHaveBeenCalled()
    await r.commands.decide(scope, {
      requestId: card!.requestId,
      revision: card!.revision,
      actionId: randomUUID(),
      choice: 'once',
    })
    await r.idle()
    expect(bridge).toHaveBeenCalledTimes(1)
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('行数 2')
    const next = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(next, randomUUID(), '核对文本行数 a\nb\n')
    await r.idle()
    const stale = (await r.queries.snapshot(next)).task!.permission!
    expect(stale.resource).toContain('linecheck.report')
    await lib.change('main', { kind: 'disable', digest })
    await expect(
      r.commands.decide(next, {
        requestId: stale.requestId,
        revision: stale.revision,
        actionId: randomUUID(),
        choice: 'once',
      }),
    ).rejects.toThrow('STALE_REVISION')
    expect(bridge).toHaveBeenCalledTimes(1)
  } finally {
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('计划、解释和拒绝执行时保留混合技能的普通只读工具', async () => {
  const shell = new LocalShell(vi.fn())
  const db = await testDatabase()
  const seen: string[][] = []
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      seen.push(tools?.map((t) => t.id) ?? [])
      return { kind: 'finish', text: '说明' }
    },
  }
  const plugin = shell.plugins('main')[0]!
  const mixed = {
    ...plugin,
    id: 'mixed',
    shell: undefined,
    skills: [
      {
        ...plugin.skills[0]!,
        id: 'mixed.inspect',
        name: '混合查询',
        toolIds: ['mixed.lookup'],
        dependencies: [{ tool: 'shell.isolated', range: '^1.0.0' }],
      },
    ],
    exports: [],
    tools: [
      {
        ...plugin.tools[0]!,
        id: 'mixed.lookup',
        permission: 'mixed.lookup',
        implementation: { kind: 'script' as const, path: 'scripts/query.js', source: 'function run(){return {}}' },
      },
    ],
  }
  const { shell: _, ...consumer } = mixed
  const runtime = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: (id) => [...shell.plugins(id), consumer],
    runPluginTool: shell.run,
    receiptKey: randomBytes(32),
  })
  try {
    await runtime.start()
    for (const mode of ['explain', 'plan', 'auto'] as const) {
      const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
      await runtime.commands.submit(scope, randomUUID(), '/skill mixed.inspect')
      await runtime.commands.submit(
        scope,
        randomUUID(),
        mode === 'auto' ? '不要使用 Shell，查询内容' : '查询内容',
        undefined,
        undefined,
        undefined,
        undefined,
        { projectMode: mode },
      )
      await runtime.idle()
      expect(seen.at(-1)).toEqual(['mixed.lookup'])
    }
    expect(seen).toHaveLength(3)
  } finally {
    await runtime.stop()
    await db.close()
  }
}, 30000)

test('目录运行环境限制变量名、值和时间', () => {
  const valid = { path: 'system', timeout: 600, env: { CI: 'true', LANG: 'C' } }
  expect(settings(valid)).toEqual(valid)
  for (const patch of [
    { path: 'custom' },
    { managed: ['nvm/../../bin'] },
    { managed: ['pyenv/3', 'pyenv/2'] },
    { managed: ['unlisted/bin'] },
    { managed: 'nvm/22' },
    { timeout: 601 },
    { timeout: 4 },
    { timeout: 5.5 },
    { env: { PATH: 'custom' } },
    { env: { CI: 'x=y' } },
  ])
    expect(() => settings({ ...valid, ...patch })).toThrow('INVALID_INPUT')
})

test('只读命令按项目和期限复用，变更参数、目录、过期和高风险命令均需重新确认', async () => {
  const bridge = vi.fn(async (_req: ProjectRequest) =>
    JSON.stringify({ stdout: '3', stderr: '', exitCode: 0, truncated: false }),
  )
  const shell = new LocalShell(bridge)
  const db = await testDatabase()
  let command = 'wc -l data'
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)

      const last = messages.at(-1)!
      if (last.role === 'tool') return { kind: 'finish', text: '结果 ' + JSON.parse(last.content).stdout }
      if (!tools?.some((t) => t.id === 'shell.read')) return { kind: 'finish', text: '不可用' }
      return {
        kind: 'call',
        toolId: 'shell.read',
        providerCallId: randomUUID(),
        params: { command, stdin: '' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', ['files'], {
    bindings: ['files.read', 'files.search'],
    installedSkills: (id) => shell.plugins(id),
    runPluginTool: shell.run,
    projectBridge: bridge,
    localDeviceKey: 'a'.repeat(64),
    receiptKey: randomBytes(32),
  })
  try {
    await r.start()
    await db
      .sql()
      .query("UPDATE access_policies SET enabled=true,device_id='mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '项目' }),
      ])

    async function run(identity = 'original') {
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      await db
        .sql()
        .query(
          "INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,device_id,root_id,directory,additional) VALUES($1,$2,$3,1,'mac','root',$4,'[]')",
          [scope.conversationId, scope.userId, scope.assistantId, JSON.stringify({ identity, path: 'src' })],
        )
      await r.commands.submit(scope, randomUUID(), 'CLI count 按行统计', undefined, 1)
      await r.idle()
      const card = (await r.queries.snapshot(scope)).task?.permission
      return {
        card,
        scope,
        decide: async (choice: 'task' | 'always' | 'deny') => {
          await r.commands.decide(scope, {
            requestId: card!.requestId,
            revision: card!.revision,
            actionId: randomUUID(),
            choice,
          })
          await r.idle()
        },
      }
    }
    const first = await run()
    expect(first.card).toMatchObject({ reusableShell: true })
    await first.decide('always')
    expect(bridge).toHaveBeenCalledTimes(1)
    expect((await run()).card).toBeFalsy()
    expect(bridge).toHaveBeenCalledTimes(2)
    expect((await db.sql().query("SELECT uses FROM access_grants WHERE choice='always'")).rows).toEqual([{ uses: 2 }])
    const history = await db
      .sql()
      .query("SELECT event,reference FROM audit_security WHERE event LIKE 'permission.shell.%' ORDER BY seq")
    expect(history.rows).toEqual(
      ['always', 'used', 'used'].map((kind) => ({
        event: 'permission.shell.' + kind,
        reference: first.card!.requestId,
      })),
    )
    const status = await r.devices.status(owner)
    expect(status.grants).toMatchObject([
      { grantId: first.card!.requestId, uses: 2, expires: expect.any(String), lastUsed: expect.any(String) },
    ])
    expect(status.history.filter((e) => e.event.startsWith('permission.shell.'))).toHaveLength(3)
    await (await run('other')).decide('deny')
    await r.devices.change(owner, { kind: 'revokeGrant', revision: status.revision, grantId: first.card!.requestId })
    expect((await r.devices.status(owner)).grants).toHaveLength(0)
    await (await run()).decide('always')
    command = 'cat data'
    await (await run()).decide('task')
    await (await run()).decide('deny')
    command = 'cat data | head'
    const pipeline = await run()
    expect(pipeline.card?.reusableShell).toBeFalsy()
    await expect(pipeline.decide('always')).rejects.toThrow()
    command = 'wc -l data'
    await db.sql().query("UPDATE access_grants SET expires_at=now()-interval '1 second'")
    await (await run()).decide('deny')
    expect(bridge).toHaveBeenCalledTimes(4)
    expect((await r.devices.status(owner)).grants).toHaveLength(0)
    const projectSettings = { path: 'system', env: { CI: 'true' }, timeout: 30, managed: ['nvm/22'] }
    await r.projectWorkspace(first.scope, { action: 'save', version: 1, settings: projectSettings, confirm: true })
    const managed = await run()
    expect(managed.card?.resource).toContain('nvm/22')
    expect(managed.card?.reusableShell).toBeFalsy()
    await expect(managed.decide('always')).rejects.toThrow()
    await r.projectWorkspace(first.scope, { action: 'reset', version: 1, confirm: true })
    await expect(
      r.commands.decide(managed.scope, {
        requestId: managed.card!.requestId,
        revision: managed.card!.revision,
        actionId: randomUUID(),
        choice: 'once',
      }),
    ).rejects.toThrow('STALE_REVISION')
    await r.idle()
    expect(bridge).toHaveBeenCalledTimes(4)
  } finally {
    await r.stop()
    await db.close()
  }
}, 30000)
