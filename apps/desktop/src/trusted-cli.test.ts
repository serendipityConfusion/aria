import { test, expect, vi } from 'vitest'
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises'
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
