import { Library } from '@aria/assistant-core/distribution/client'
import { test, expect, vi } from 'vitest'
import { mkdtemp, rm, writeFile, chmod, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID, randomBytes } from 'node:crypto'
import { createRuntime, owner } from '@aria/assistant-core'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import type { ProjectRequest } from '@aria/assistant-core/platform/project'
import { TrustedCli } from './trusted-cli.js'

const entry = { assistant: 'main', id: 'count', description: '按行统计', program: 'wc', mode: 'read' }
test('仅发现当前助手私有配置内的可信程序，忽略 PATH，配置变更撤销旧注册', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-trust-'))
  const config = join(dir, 'cli.json')
  const bridge = vi.fn()
  const cli = new TrustedCli(bridge, config)
  try {
    expect(cli.plugins('main')).toEqual([])
    const save = (...v: unknown[]) => writeFile(config, JSON.stringify(v), { mode: 0o600 })
    await save(entry)
    const first = cli.plugins('main')[0]!
    expect(first.tools[0]?.implementation).toMatchObject({
      program: 'trusted',
      command: { executable: '/usr/bin/wc', mode: 'read' },
    })
    expect(cli.plugins('life')).toEqual([])
    await save({ ...entry, mode: 'network' })
    expect(cli.plugins('main')[0]?.digest).not.toBe(first.digest)
    for (const patch of [
      { program: './wc' },
      { program: '/tmp/wc' },
      { mode: 'write' },
      { args: ['-e'] },
      { timeoutMs: 0 },
    ]) {
      await save({ ...entry, ...patch })
      expect(cli.plugins('main')).toEqual([])
    }
    await save(entry, entry)
    expect(cli.plugins('main')).toEqual([])
    await save(entry)
    await chmod(config, 0o644)
    expect(cli.plugins('main')).toEqual([])
    expect(bridge).not.toHaveBeenCalled()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('可信 CLI 对话授权绑定程序、助手及单一会话目录，换目录或改配置后不能执行旧卡', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-trust-'))
  const config = join(dir, 'cli.json')
  const save = (mode: string) => writeFile(config, JSON.stringify([{ ...entry, mode }]), { mode: 0o600 })
  const bridge = vi.fn(async (_req: ProjectRequest) =>
    JSON.stringify({ stdout: '3', stderr: '', exitCode: 0, truncated: false }),
  )
  const cli = new TrustedCli(bridge, config)
  const db = await testDatabase()
  const offered: string[][] = []
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      offered.push(tools?.map((t) => t.id) ?? [])
      const last = messages.at(-1)!
      if (last.role === 'tool') return { kind: 'finish', text: '结果 ' + JSON.parse(last.content).stdout }
      if (!tools?.some((t) => t.id === 'trustedcli.count')) return { kind: 'finish', text: '不可用' }
      return {
        kind: 'call',
        toolId: 'trustedcli.count',
        providerCallId: randomUUID(),
        params: { argv: ['-l', 'data'], stdin: '' },
      }
    },
  }
  await save('read')
  const r = await createRuntime(db, model, '../../plugins', ['files'], {
    bindings: ['files.read', 'files.search'],
    installedSkills: (id) => cli.plugins(id),
    runPluginTool: cli.run,
    receiptKey: randomBytes(32),
  })
  try {
    await r.start()
    await db
      .sql()
      .query("UPDATE access_policies SET device_id='mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '项目' }),
      ])
    for (const action of ['absent', 'network', 'multiple', 'config', 'scope', 'approve']) {
      await save(action === 'network' ? 'network' : 'read')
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
      if (action === 'approve') await r.commands.submit(scope, randomUUID(), '/skill trustedcli.count', undefined, 1)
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
      if (['absent', 'network', 'multiple'].includes(action)) {
        expect(card).toBeFalsy()
        expect(offered.at(-1) ?? []).not.toContain('trustedcli.count')
        continue
      }
      expect(card, JSON.stringify({ action, offered, task: snapshot.task })).toMatchObject({
        onceOnly: true,
        toolId: 'trustedcli.count',
      })
      expect(card!.resource).toContain('/usr/bin/wc')
      expect(card!.resource).toContain('项目/src')
      expect(card!.arguments).toContain('data')
      const decide = () =>
        r.commands.decide(scope, {
          requestId: card!.requestId,
          revision: card!.revision,
          actionId: randomUUID(),
          choice: 'once',
        })
      if (action === 'config') await save('scratch')
      if (action === 'scope')
        await db.sql().query('UPDATE access_directories SET version=2 WHERE conversation_id=$1', [scope.conversationId])
      if (action !== 'approve') {
        await expect(decide()).rejects.toThrow('STALE_REVISION')
        continue
      }
      await decide()
      await r.idle()
      expect(bridge).toHaveBeenCalledTimes(1)
      expect(bridge.mock.calls[0]?.[0]).toMatchObject({
        kind: 'cli',
        mode: 'read',
        argv: ['-l', 'data'],
        directory: { rootId: 'root', identity: 'original', path: 'src' },
      })
      expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('结果 3')
    }
  } finally {
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('CLI 自动选择、帮助、非零退出修正和连续调用都要独立审批，保留脱敏回执', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-select-'))
  const config = join(dir, 'cli.json')
  await writeFile(
    config,
    JSON.stringify([
      { ...entry, mode: 'isolated' },
      { ...entry, program: 'sort', id: 'sort', description: '排序', mode: 'isolated' },
      { ...entry, id: 'project' },
    ]),
    { mode: 0o600 },
  )
  const calls = [
    ['sort', '--help'],
    ['sort', '-bad'],
    ['sort', '-r'],
    ['count', '-l'],
  ]
  const receipts = [
    ['usage: sort -r', '', 0],
    ['', 'bad option', 2],
    ['b\na\n', '', 0],
    ['2', '', 0],
  ]
  let n = 0
  const bridge = vi.fn(async (req: ProjectRequest) => {
    if (req.kind !== 'cli') throw Error()
    const [stdout, stderr, exitCode] = receipts[n++]!
    return JSON.stringify({ stdout, stderr, exitCode, truncated: false })
  })
  const cli = new TrustedCli(bridge, config)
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
        toolId: 'trustedcli.' + name,
        providerCallId: randomUUID(),
        params: { argv: [arg], stdin: n ? 'a\nb\n' : '' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: (id) => cli.plugins(id),
    runPluginTool: cli.run,
    receiptKey: randomBytes(32),
  })
  try {
    await r.start()
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, randomUUID(), '请用本机命令行先排序再统计行数')
    const ids: string[] = []
    for (const [i, [name, arg]] of calls.entries()) {
      await r.idle()
      const s = await r.queries.snapshot(scope)
      const card = s.task?.permission
      expect(card, JSON.stringify({ seen, task: s.task, msg: s.messages.at(-1) })).toMatchObject({
        toolId: 'trustedcli.' + name,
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
    for (const tools of seen) expect(tools).toEqual(['trustedcli.count', 'trustedcli.sort'])
    expect(evidence[1]).toMatchObject({ exitCode: 2, stderr: 'bad option' })
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('共 2 行')
    const trace = await r.queries.toolCall(scope, ids[1]!)
    expect(trace.status).toBe('failed')
    expect((await r.queries.toolCall(scope, ids[0]!)).params).toMatchObject({ 操作: '--help' })
    expect(trace.result).toMatchObject({ 退出码: 2, 错误输出字节: 10 })
    expect(JSON.stringify(trace)).not.toMatch(/bad option|-bad/)
  } finally {
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('技能引用本机 CLI 必须显式共享，版本核验只复用同一程序，预览不运行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-skillcli-'))
  const config = join(dir, 'cli.json')
  const key = randomBytes(32)
  const save = (share: boolean) =>
    writeFile(config, JSON.stringify([{ ...entry, id: 'lines', mode: 'isolated', share }]), { mode: 0o600 })
  const bridge = vi.fn(async (req: ProjectRequest) =>
    JSON.stringify({
      stdout: req.kind === 'cli' && req.argv[0] === '--version' ? 'wc 2.3.1\n' : '2',
      stderr: '',
      exitCode: 0,
      truncated: false,
    }),
  )
  const cli = new TrustedCli(bridge, config)
  const lib = new Library(dir, undefined, key, 'desktop', (id) => cli.plugins(id))
  const raw = await readFile('examples/cli-skill.json', 'utf8')
  const pkg = JSON.parse(raw)
  const manifest = JSON.parse(pkg.files[0].text)
  const versioned = (cliRange: string) => {
    manifest.skills[0].dependencies[0].cliRange = cliRange
    pkg.files[0].text = JSON.stringify(manifest)
    return JSON.stringify(pkg)
  }
  const status = async (raw: string) => (await lib.previewLocal(raw)).diagnostics?.references[0]?.status
  const db = await testDatabase()
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
      const last = messages.at(-1)!
      if (last.role === 'tool') return { kind: 'finish', text: '行数 ' + JSON.parse(last.content).stdout }
      if (!bridge.mock.calls.length)
        return {
          kind: 'call',
          toolId: 'trustedcli.lines',
          providerCallId: randomUUID(),
          params: { argv: ['--version'], stdin: '' },
        }
      return {
        kind: 'call',
        toolId: 'trustedcli.lines',
        providerCallId: randomUUID(),
        params: { argv: ['-l'], stdin: 'a\nb\n' },
      }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: (id, v) => [...lib.skills(id, v), ...cli.plugins(id)],
    runPluginTool: cli.run,
    receiptKey: key,
  })
  try {
    expect(await status(raw)).toBe('missing')
    await save(false)
    expect(await status(raw)).toBe('private')
    await save(true)
    expect(await status(raw)).toBe('restricted')
    const required = versioned('^2.2.0')
    expect(await status(required)).toBe('cliUnknown')
    expect(bridge).not.toHaveBeenCalled()
    await r.start()
    const versionScope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(versionScope, randomUUID(), '/skill trustedcli.lines')
    await r.commands.submit(versionScope, randomUUID(), '只查看 --version')
    await r.idle()
    const probe = (await r.queries.snapshot(versionScope)).task?.permission
    expect(probe?.arguments).toContain('--version')
    expect(bridge).not.toHaveBeenCalled()
    await r.commands.decide(versionScope, {
      requestId: probe!.requestId,
      revision: probe!.revision,
      actionId: randomUUID(),
      choice: 'once',
    })
    await r.idle()
    expect((await r.queries.snapshot(versionScope)).messages.at(-1)?.content).toContain('2.3.1')
    expect(await status(versioned('^3.0.0'))).toBe('cliVersion')
    expect(await status(required)).toBe('restricted')
    const { digest } = await lib.previewLocal(required)
    await lib.installLocal('main', required, digest)
    await lib.change('main', { kind: 'enable', digest })
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(scope, randomUUID(), '核对文本行数 a\nb\n')
    await r.idle()
    const card = (await r.queries.snapshot(scope)).task?.permission
    expect(card).toMatchObject({ toolId: 'trustedcli.lines', onceOnly: true })
    expect(bridge).toHaveBeenCalledTimes(1)
    await r.commands.decide(scope, {
      requestId: card!.requestId,
      revision: card!.revision,
      actionId: randomUUID(),
      choice: 'once',
    })
    await r.idle()
    expect(bridge).toHaveBeenCalledTimes(2)
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('行数 2')
    const next = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(next, randomUUID(), '核对文本行数 a\nb\n')
    await r.idle()
    const stale = (await r.queries.snapshot(next)).task!.permission!
    expect(stale.resource).toContain('linecheck.report')
    await save(false)
    await expect(
      r.commands.decide(next, {
        requestId: stale.requestId,
        revision: stale.revision,
        actionId: randomUUID(),
        choice: 'once',
      }),
    ).rejects.toThrow('STALE_REVISION')
    expect(bridge).toHaveBeenCalledTimes(2)
  } finally {
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
