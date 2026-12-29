import { existsSync } from 'node:fs'
import { test, expect, vi } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRuntime, owner } from '@aria/assistant-core'
import { Library } from '@aria/assistant-core/distribution/client'
import { validateArtifact } from '@aria/assistant-core/distribution/format'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import { runPluginTool } from './plugin-tools.js'

const example = async () => ({
  files: await Promise.all(
    ['manifest.yaml', 'skills/cost.md', 'skills/time.md', 'tools/estimate.multiply.json', 'scripts/multiply.js'].map(
      async (path) => ({ path, text: await readFile(join('examples/estimate', path), 'utf8') }),
    ),
  ),
})
async function remote() {
  const pkg = await example()
  pkg.files.pop()
  pkg.files[0]!.text = pkg.files[0]!.text.replace('kind: none', 'kind: third_party, hosts: [catalog.example.org]')
  const file = pkg.files[3]!
  file.text = JSON.stringify({
    ...JSON.parse(file.text),
    implementation: { kind: 'https', url: 'https://catalog.example.org/quote' },
  })
  return pkg
}

test('只允许本机安装受限工具，签名资源、错误目标、篡改声明及多余脚本均拒绝', async () => {
  const pkg = await example()
  await expect(validateArtifact('plugin', pkg)).rejects.toThrow()
  const raw = JSON.stringify(pkg)
  const http = JSON.stringify(await remote())
  for (const invalid of [
    raw.replace('clock.now', 'unregistered.now'),
    raw.replace('effect: read', 'effect: write'),
    raw.replace('target: server', 'target: device'),
    raw.replace('scripts/multiply.js', '../multiply.js'),
    raw.replace('kind: none', 'kind: third_party'),
    raw.replace('estimate.multiply]', 'clock.now]'),
    raw.replace('clock.now]', 'calendar.create, clock.now]'),
    raw.replace('hours', 'apiKey'),
    http.replace('https://', 'http://'),
    http.replace('https://catalog', 'https://other'),
    http.replace('/quote', '/quote?auth=key'),
    http.replaceAll('catalog.example.org', '127.0.0.1'),
  ])
    await expect(validateArtifact('plugin', JSON.parse(invalid), true)).rejects.toThrow()
})

test('插件 HTTPS 查询逐次批准、不重放、不在日志中保留参数，引用的时钟服从工具开关', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-tools-test-'))
  const key = randomBytes(32)
  const lib = new Library(dir, undefined, key)
  const raw = JSON.stringify(await remote())
  const preview = await lib.previewLocal(raw)
  await lib.installLocal('main', raw, preview.digest)
  await lib.change('main', { kind: 'enable', digest: preview.digest })
  const db = await testDatabase()
  let repeat = false
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose === 'decision' && tools?.[0]?.id === 'estimate.multiply') {
        const pair = messages.at(-1)!
        if (pair.role === 'tool' && repeat) {
          repeat = false
          return { kind: 'call', toolId: tools[0].id, providerCallId: randomUUID(), params: { hours: 8, rate: 23 } }
        }
        if (pair.role === 'tool') return { kind: 'finish', text: '总费用 ' + JSON.parse(pair.content).total }
        return { kind: 'call', toolId: tools[0].id, providerCallId: randomUUID(), params: { hours: 7, rate: 23 } }
      }
      return demoProvider.request(purpose, messages, max, signal, tools, preview)
    },
  }
  const r = await createRuntime(db, model, '../../plugins', ['clock'], {
    bindings: ['clock.now'],
    installedSkills: lib.skills,
    receiptKey: key,
    runPluginTool,
  })
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ total: 161 }))
  try {
    await r.start()
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    const send = async (text: string) => {
      await r.commands.submit(scope, randomUUID(), text)
      await r.idle()
      return r.queries.snapshot(scope)
    }
    expect((await send('核对交付时间，上海')).messages.at(-1)?.content).toContain('上海当地时间')
    const panel = await r.plugins.list(owner)
    await r.plugins.change(owner, { id: 'clock', enabled: false, revision: panel.revision })
    await expect(send('/skill estimate.time')).rejects.toThrow('SKILL_UNAVAILABLE')
    expect((await r.devices.status(owner)).enabled).toBe(false)
    for (const choice of ['deny', 'once'] as const) {
      const snap = await send('工时估价，7小时，每小时23元')
      const card = snap.task?.permission
      expect(card).toMatchObject({
        onceOnly: true,
        toolId: 'estimate.multiply',
        resource: 'GET https://catalog.example.org/quote',
      })
      expect(JSON.parse(card!.arguments!)).toEqual({ hours: 7, rate: 23 })
      expect(transport).not.toHaveBeenCalled()
      const action = { actionId: randomUUID(), requestId: card!.requestId, revision: card!.revision, choice }
      await expect(r.commands.decide(scope, { ...action, choice: 'always' })).rejects.toThrow('INVALID_MESSAGE')
      await r.commands.decide(scope, action)
      await r.idle()
      await r.commands.decide(scope, action)
      await r.idle()
      if (choice === 'deny') expect(transport).not.toHaveBeenCalled()
      else {
        expect(transport).toHaveBeenCalledTimes(1)
        const [url, init] = transport.mock.calls[0]!
        expect(new URL(String(url)).searchParams.get('hours')).toBe('7')
        expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
        expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('总费用 161')
        expect(await r.queries.toolCall(scope, card!.callId)).toMatchObject({
          status: 'succeeded',
          policy: { maxRetries: 0 },
        })
        expect(JSON.stringify(await r.audit.search(scope))).not.toContain('hours')
      }
    }
    repeat = true
    transport.mockClear()
    let current = await send('工时估价，分两次查询')
    for (const hours of [7, 8]) {
      const card = current.task!.permission!
      expect(JSON.parse(card.arguments!)).toMatchObject({ hours })
      expect(transport).toHaveBeenCalledTimes(hours - 7)
      await r.commands.decide(scope, {
        requestId: card.requestId,
        revision: card.revision,
        actionId: randomUUID(),
        choice: 'once',
      })
      await r.idle()
      current = await r.queries.snapshot(scope)
    }
    expect(transport).toHaveBeenCalledTimes(2)
    expect(current.messages.at(-1)?.content).toBe('总费用 161')
    const rows = (
      await db
        .sql()
        .query("SELECT spec,result FROM task_reads WHERE task_id=$1 AND spec ? 'localTool'", [current.task!.taskId])
    ).rows
    expect(rows).toHaveLength(2)
    expect(JSON.stringify(rows)).not.toMatch(/hours|rate|sealed/)
    const pending = (await send('工时估价，7小时，每小时23元')).task!.permission!
    await lib.change('main', { kind: 'disable', digest: preview.digest })
    const decision = { requestId: pending.requestId, revision: pending.revision, actionId: randomUUID() }
    await expect(r.commands.decide(scope, { ...decision, choice: 'once' })).rejects.toThrow('STALE_REVISION')
    await r.commands.decide(scope, { ...decision, choice: 'deny' })
    await r.idle()
    expect(transport).toHaveBeenCalledTimes(2)
  } finally {
    transport.mockRestore()
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('HTTPS 查询限制响应类型和大小，拒绝跳转、错误状态和损坏的 JSON', async () => {
  const impl = { kind: 'https' as const, url: 'https://catalog.example.org/quote' }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected request'))
  try {
    for (const response of [
      Response.redirect('https://other.example.org'),
      Response.json({ error: 'refused' }, { status: 403 }),
      new Response('<html>not JSON</html>'),
      Response.json({ text: 'x'.repeat(65536) }),
      new Response('{', { headers: { 'content-type': 'application/json' } }),
    ]) {
      fetchMock.mockResolvedValueOnce(response)
      await expect(runPluginTool(impl, {}, new AbortController().signal)).rejects.toThrow()
    }
    expect(fetchMock).toHaveBeenCalledTimes(5)
  } finally {
    fetchMock.mockRestore()
  }
})

test('跨插件工具只用活动版本，逐次确认；升级、停用再启用均使旧审批失效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-cross-test-'))
  const key = randomBytes(32)
  const lib = new Library(dir, undefined, key, 'desktop')
  const read = (id: string) => readFile('examples/dependencies/' + id + '.json', 'utf8')
  const install = async (raw: string) => {
    const { digest } = await lib.previewLocal(raw)
    await lib.installLocal('main', raw, digest)
    await lib.change('main', { kind: 'enable', digest })
    return digest
  }
  const provider = await read('estimate')
  let digest = await install(provider)
  await install(await read('quote'))
  const db = await testDatabase()
  const runner = vi.fn(runPluginTool)
  let revoke = false
  const offered: string[][] = []
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, max, signal, tools, preview) {
      if (purpose === 'decision') {
        offered.push(tools?.map((t) => t.id) ?? [])
        if (revoke) {
          revoke = false
          await lib.change('main', { kind: 'disable', digest })
          await lib.change('main', { kind: 'enable', digest })
        }
        const last = messages.at(-1)!
        if (last.role === 'tool') return { kind: 'finish', text: '合计 ' + JSON.parse(last.content).total }
        return { kind: 'call', toolId: 'rates.multiply', providerCallId: randomUUID(), params: { hours: 7, rate: 23 } }
      }
      return demoProvider.request(purpose, messages, max, signal, tools, preview)
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: lib.skills,
    receiptKey: key,
    runPluginTool: runner,
  })
  try {
    await r.start()
    const scope = { ...owner, conversationId: await r.commands.create(owner) }
    expect((await r.devices.status(owner)).enabled).toBe(false)
    for (const action of ['reactivate', 'upgrade', 'approve']) {
      await r.commands.submit(scope, randomUUID(), '报价合计，7小时，每小时23元')
      await r.idle()
      const card = (await r.queries.snapshot(scope)).task?.permission
      expect(offered.at(-1)).toEqual(['rates.multiply'])
      expect(card).toMatchObject({ onceOnly: true, toolId: 'rates.multiply' })
      expect(card!.resource).toContain(
        'quote.total@1.0.0 → rates.multiply@' + (action === 'approve' ? '1.2.1' : '1.2.0'),
      )
      expect(runner).not.toHaveBeenCalled()
      const decision = { requestId: card!.requestId, revision: card!.revision, actionId: randomUUID() }
      if (action === 'reactivate') {
        await lib.change('main', { kind: 'disable', digest })
        await lib.change('main', { kind: 'enable', digest })
      }
      if (action === 'upgrade') digest = await install(provider.replace('1.2.0', '1.2.1'))
      if (action !== 'approve') {
        await expect(r.commands.decide(scope, { ...decision, choice: 'once' })).rejects.toThrow('STALE_REVISION')
        await r.commands.decide(scope, { ...decision, choice: 'deny' })
        await r.idle()
        expect(runner).not.toHaveBeenCalled()
      } else {
        await r.commands.decide(scope, { ...decision, choice: 'once' })
        await r.idle()
        await r.commands.decide(scope, { ...decision, choice: 'once' })
        expect(runner).toHaveBeenCalledTimes(1)
        expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('合计 161')
        expect(await r.queries.toolCall(scope, card!.callId)).toMatchObject({ policy: { maxRetries: 0 } })
      }
    }
    revoke = true
    const fresh = { ...owner, conversationId: await r.commands.create(owner) }
    await r.commands.submit(fresh, randomUUID(), '报价合计，7小时，每小时23元')
    await r.idle()
    expect(revoke).toBe(false)
    expect((await r.queries.snapshot(fresh)).task?.permission).toBeFalsy()
    expect(runner).toHaveBeenCalledTimes(1)
  } finally {
    await r.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

const cliExample = () => readFile('examples/local-cli.json', 'utf8')
test('CLI 清单仅接受固定的 v2 工具、参数和结果契约', async () => {
  const pkg = JSON.parse(await cliExample())
  const file = pkg.files.find((f: { path: string }) => f.path === 'tools/localcli.git.json')
  const original = JSON.parse(file.text)
  const validate = () => validateArtifact('plugin', pkg, true)
  await expect(validate()).resolves.toBeDefined()
  await expect(validateArtifact('plugin', pkg, false)).rejects.toThrow()
  const manifest = pkg.files[0]
  const saved = manifest.text
  const legacy = JSON.parse(saved)
  legacy.schemaVersion = 1
  delete legacy.exports
  manifest.text = JSON.stringify(legacy)
  await expect(validate()).rejects.toThrow()
  manifest.text = saved
  for (const implementation of [
    { kind: 'cli', program: 'bash' },
    { kind: 'cli', program: 'git', args: ['status'] },
    { kind: 'cli', program: '/usr/bin/git' },
    { kind: 'cli', program: 'jq' },
  ]) {
    file.text = JSON.stringify({ ...original, implementation })
    await expect(validate()).rejects.toThrow()
  }
})
test.runIf(process.platform === 'darwin')('Git 仅比较文字，重复内容无差异，参数无法追加选项', async () => {
  const run = (params: Record<string, unknown>, signal = new AbortController().signal) =>
    runPluginTool({ kind: 'cli', program: 'git' }, params, signal)
  const before = '$(whoami)\n',
    after = '--help\n'
  expect((await run({ before, after })).stdout).toContain('-$(whoami)\n+--help')
  expect(await run({ before, after: before })).toEqual({ stdout: '' })
  await expect(run({ before, after, args: ['--help'] })).rejects.toThrow()
  await expect(run({ before, after: 'a'.repeat(16384) })).rejects.toThrow()
  await expect(run({ before, after }, AbortSignal.abort())).rejects.toThrow()
})
test.runIf(process.platform === 'darwin' && ['/opt/homebrew/bin/jq', '/usr/local/bin/jq'].some(existsSync))(
  'jq 只格式化单个 JSON，不解释用户过滤器',
  async () => {
    const run = (json: string) => runPluginTool({ kind: 'cli', program: 'jq' }, { json }, new AbortController().signal)
    expect(await run('{"z":1,"a":"$HOME"}')).toEqual({ stdout: '{\n  "a": "$HOME",\n  "z": 1\n}\n' })
    await expect(run('{} {}')).rejects.toThrow()
    await expect(run('['.repeat(100) + '0,'.repeat(500) + '1' + ']'.repeat(100))).rejects.toThrow()
  },
)
test.runIf(process.platform === 'darwin')(
  '直连 CLI 即使关闭普通审批也只许逐次执行并回传真实差异',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aria-cli-test-'))
    const key = randomBytes(32)
    const lib = new Library(dir, undefined, key, 'desktop')
    const raw = await cliExample()
    const { digest } = await lib.previewLocal(raw)
    await lib.installLocal('main', raw, digest)
    await lib.change('main', { kind: 'enable', digest })
    const db = await testDatabase()
    const runner = vi.fn(runPluginTool)
    const model: Provider = {
      ...demoProvider,
      async request(purpose, messages, max, signal, tools, preview) {
        if (purpose !== 'decision') return demoProvider.request(purpose, messages, max, signal, tools, preview)
        const last = messages.at(-1)!
        if (last.role === 'tool') return { kind: 'finish', text: JSON.parse(last.content).stdout }
        return {
          kind: 'call',
          toolId: 'localcli.git',
          providerCallId: randomUUID(),
          params: { before: 'hello\n', after: 'world\n' },
        }
      },
    }
    const r = await createRuntime(db, model, '../../plugins', [], {
      installedSkills: lib.skills,
      receiptKey: key,
      runPluginTool: runner,
    })
    try {
      await r.start()
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      expect((await r.devices.status(owner)).enabled).toBe(false)
      for (const choice of ['deny', 'once'] as const) {
        await r.commands.submit(scope, randomUUID(), '比较文本 hello 和 world')
        await r.idle()
        const card = (await r.queries.snapshot(scope)).task?.permission
        expect(card).toMatchObject({ onceOnly: true, toolId: 'localcli.git' })
        expect(card!.resource).toContain('git diff --no-index')
        expect(card!.arguments).toContain('hello')
        expect(card!.destination).toContain('隔离')
        await expect(
          r.commands.decide(scope, {
            requestId: card!.requestId,
            revision: card!.revision,
            actionId: randomUUID(),
            choice: 'always',
          }),
        ).rejects.toThrow('INVALID_MESSAGE')
        expect(runner).not.toHaveBeenCalled()
        await r.commands.decide(scope, {
          requestId: card!.requestId,
          revision: card!.revision,
          actionId: randomUUID(),
          choice,
        })
        await r.idle()
      }
      expect(runner).toHaveBeenCalledTimes(1)
      expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toContain('-hello\n+world')
    } finally {
      await r.stop()
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
  30000,
)
