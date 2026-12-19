import { randomUUID, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import { createRuntime, owner } from '@aria/assistant-core'
import { Library } from '@aria/assistant-core/distribution/client'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, type Provider } from '@aria/assistant-core/providers'
import { createHttpApp } from './http.js'

test('Web 仅导入确认过的 Codex 文本，显式和隐式调用按需加载并审计指定参考资料', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aria-codex-'))
  const library = new Library(home, undefined, randomBytes(32))
  const db = await testDatabase()
  const trace: { purpose: string; data: string }[] = []
  let path = 'references/a.md'
  let page = 1
  const model: Provider = {
    ...demoProvider,
    async request(purpose, messages, _max, _signal, tools) {
      trace.push({ purpose, data: JSON.stringify({ messages, tools }) })
      if (purpose === 'intent') return { kind: 'intent', relation: 'new', keywords: ['$verse'] }
      if (!tools?.length) return { kind: 'finish', text: 'none' }
      if (messages.at(-1)?.role === 'tool') return { kind: 'finish', text: 'checked' }
      return { kind: 'call', toolId: 'skill.reference', params: { path, page }, providerCallId: randomUUID() }
    },
  }
  const runtime = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: library.skills,
    receiptKey: randomBytes(32),
  })
  const origin = 'http://localhost:3210'
  const { app } = await createHttpApp({ db, runtime, origin, library })
  try {
    await app.init()
    await runtime.start()
    const headers = { origin, 'x-csrf-token': (await app.inject({ url: '/api/session' })).json().csrf }
    const post = (url: string, payload: object, auth = true) =>
      app.inject({ url: '/api/library' + url, method: 'POST', headers: auth ? headers : {}, payload })
    const pkg = {
      kind: 'codex-skill',
      files: [
        { path: 'SKILL.md', text: '---\nname: verse\ndescription: 识别格律与对仗\n---\nBODY_ONLY scripts/test.py' },
        { path: 'references/a.md', text: 'NEED_ONLY' },
        { path: 'references/b.md', text: 'UNUSED' + '文'.repeat(70000) },
      ],
      scripts: ['scripts/test.py'],
    }
    const preview = '/codex/preview'
    const confirm = '/codex/confirm'
    expect((await post(preview, pkg, false)).statusCode).toBe(403)
    expect((await post(preview, { files: [] })).statusCode).toBe(400)
    const res = await post(preview, pkg)
    expect(res.statusCode).toBe(200)
    const { digest } = res.json()
    expect(res.json()).toMatchObject({ codex: { name: 'verse', scripts: pkg.scripts } })
    expect((await post(confirm + '?assistant=life', { confirm: true, digest })).statusCode).toBe(409)
    expect((await post(confirm, { digest: 'wrong', confirm: true })).statusCode).toBe(409)
    expect((await post(confirm, { digest, confirm: true })).json()).toMatchObject({ installed: [{ active: false }] })
    expect((await post(confirm, { digest, confirm: true })).statusCode).toBe(409)
    const ask = async (text: string) => {
      const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
      await runtime.commands.submit(scope, randomUUID(), text)
      await runtime.idle()
      return { ...(await runtime.queries.snapshot(scope)), scope }
    }
    await expect(ask('$verse 测试')).rejects.toThrow('SKILL_UNAVAILABLE')
    expect(trace).toHaveLength(0)
    expect((await post('', { kind: 'enable', digest })).statusCode).toBe(200)
    const snap = await ask('$verse 试一下')
    expect(snap.messages.at(-1)?.content).toBe('checked')
    expect(trace.map((t) => t.purpose)).toEqual(['decision', 'decision'])
    expect(trace[0]!.data).toContain('BODY_ONLY')
    expect(trace[0]!.data).not.toContain('NEED_ONLY')
    expect(trace[1]!.data).toContain('NEED_ONLY')
    expect(JSON.stringify(trace)).not.toContain('UNUSED')
    expect(snap.events.some((e) => e.type === 'tool.result' && e.data.toolId === 'skill.reference')).toBe(true)
    expect(JSON.stringify(await runtime.log.search(snap.scope))).not.toContain('NEED_ONLY')
    trace.length = 0
    await ask('请看一下这首诗')
    expect(trace.map((t) => t.purpose)).toEqual(['intent', 'decision', 'decision'])
    expect(trace[0]!.data).toContain('识别格律与对仗')
    expect(trace[0]!.data).not.toContain('BODY_ONLY')
    trace.length = 0
    path = 'references/b.md'
    page = 2
    const paged = await ask('请用 $verse 核对附件')
    expect(paged.messages.at(-1)?.content).toBe('checked')
    expect(trace.map((t) => t.purpose)).toEqual(['decision', 'decision'])
    expect(trace[1]!.data).not.toContain('UNUSED')
    expect(trace[1]!.data.match(/文/g)?.length).toBeGreaterThanOrEqual(4000)
    expect(trace[1]!.data.length).toBeLessThan(10000)
    page = 1
    path = 'references/../SKILL.md'
    trace.length = 0
    const bad = await ask('$verse 试一下')
    expect(bad.events.some((e) => e.data.code === 'INVALID_INPUT')).toBe(true)
    expect(trace).toHaveLength(1)
    await post('', { kind: 'disable', digest })
    await expect(ask('$verse 再试')).rejects.toThrow('SKILL_UNAVAILABLE')
    const batch = randomUUID()
    const stage = (name: string) =>
      post(preview + '?batch=' + batch, {
        ...pkg,
        files: [{ path: 'SKILL.md', text: pkg.files[0]!.text.replace('verse', name) }],
      })
    const digests = [(await stage('first')).json().digest, (await stage('second')).json().digest]
    const accept = { batch, digests, confirm: true, enable: true }
    expect((await post(confirm, { ...accept, digests: [digests[0], 'wrong'] })).statusCode).toBe(409)
    expect((await post(confirm, { ...accept, batch: randomUUID() })).statusCode).toBe(409)
    expect((await post(confirm + '?assistant=life', accept)).statusCode).toBe(409)
    expect((await post(confirm, accept)).json()).toMatchObject({
      installed: [{ active: false }, { active: true }, { active: true }],
    })
    expect((await post(confirm, accept)).statusCode).toBe(409)
    expect(
      (await post(preview, { ...pkg, sources: [{ path: 'scripts/test.py', text: 'print(42)' }] })).statusCode,
    ).toBe(400)
  } finally {
    await app.close()
    await runtime.stop()
    await db.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('技能脚本逐次确认并校验当前版本，拒绝和重复提交均不执行，参考资料和脚本可组合', async () => {
  const { runCodexJS } = await import('@aria/assistant-core/platform/script')
  const home = await mkdtemp(join(tmpdir(), 'aria-codex-js-'))
  const key = randomBytes(32)
  const library = new Library(home, undefined, key)
  const source = 'function run({value}){ /* PRIVATE_SOURCE */ return {answer:value*2} }'
  const pkg = {
    kind: 'codex-skill' as const,
    files: [
      { path: 'SKILL.md', text: '---\nname: math\ndescription: 测试乘法\n---\n参考资料后调用脚本' },
      { path: 'references/r.md', text: '21' },
    ],
    scripts: ['scripts/double.js'],
    sources: [{ path: 'scripts/double.js', text: source }],
  }
  const install = async () => {
    const { digest } = await library.previewCodex(pkg)
    await library.installBatch('main', [{ digest, raw: JSON.stringify(pkg) }], true)
  }
  await install()
  let runs = 0
  const db = await testDatabase()
  const model: Provider = {
    ...demoProvider,
    async request(_purpose, messages, _max, _signal, tools) {
      expect(JSON.stringify({ messages, tools })).not.toContain('PRIVATE_SOURCE')
      const count = messages.filter((m) => m.role === 'tool').length
      if (!count)
        return {
          kind: 'call',
          toolId: 'skill.reference',
          params: { path: 'references/r.md', page: 1 },
          providerCallId: randomUUID(),
        }
      if (count <= 2)
        return {
          kind: 'call',
          toolId: tools!.find((t) => t.id.includes('.script_'))!.id,
          params: { input: { value: 20 + count } },
          providerCallId: randomUUID(),
        }
      return { kind: 'finish', text: '结果' + JSON.parse(messages.at(-1)!.content).answer }
    },
  }
  const r = await createRuntime(db, model, '../../plugins', [], {
    installedSkills: library.skills,
    receiptKey: key,
    runPluginTool: async (...args) => {
      runs++
      return runCodexJS(...args)
    },
  })
  try {
    await r.start()
    expect((await r.devices.status(owner)).enabled).toBe(false)
    const start = async () => {
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      await r.commands.submit(scope, randomUUID(), '$math 请计算')
      await r.idle()
      return scope
    }
    const action = (card: import('@aria/contracts').PermissionCard) => ({
      actionId: randomUUID(),
      choice: 'once' as const,
      requestId: card.requestId,
      revision: card.revision,
      writeDigest: card.writeDigest!,
    })
    const scope = await start()
    for (const n of [21, 22]) {
      const snap = await r.queries.snapshot(scope)
      const card = snap.task?.permission
      expect(card).toMatchObject({
        scriptRequest: true,
        onceOnly: true,
        scriptPreview: { path: 'scripts/double.js', source },
      })
      expect(JSON.parse(card!.arguments!)).toEqual({ input: { value: n } })
      expect(runs).toBe(n - 21)
      const { writeDigest, ...legacy } = action(card!)
      await expect(r.commands.decide(scope, legacy)).rejects.toThrow('INVALID_MESSAGE')
      await expect(r.commands.decide(scope, { ...legacy, writeDigest: '0'.repeat(64) })).rejects.toThrow(
        'INVALID_MESSAGE',
      )
      await expect(r.commands.decide(scope, { ...legacy, choice: 'always', writeDigest })).rejects.toThrow(
        'INVALID_MESSAGE',
      )
      const once = action(card!)
      await r.commands.decide(scope, once)
      await r.idle()
      await r.commands.decide(scope, once)
      await r.idle()
      expect(await r.queries.toolCall(scope, card!.callId)).toMatchObject({
        status: 'succeeded',
        policy: { maxRetries: 0 },
      })
    }
    expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toBe('结果44')
    expect(JSON.stringify(await r.log.search(scope))).not.toContain('PRIVATE_SOURCE')
    await r.devices.change(owner, {
      kind: 'permissions',
      enabled: true,
      revision: (await r.devices.status(owner)).revision,
    })
    const other = await start()
    const pending = (await r.queries.snapshot(other)).task!.permission!
    expect(pending.scriptPreview?.source).toBe(source)
    pkg.sources[0]!.text = 'function run(){return {answer:0}}'
    await install()
    expect((await r.queries.snapshot(other)).task?.permission?.scriptPreview).toBeUndefined()
    await expect(r.commands.decide(other, action(pending))).rejects.toThrow('STALE_REVISION')
    await r.commands.decide(other, {
      actionId: randomUUID(),
      choice: 'deny',
      requestId: pending.requestId,
      revision: pending.revision,
    })
    await r.idle()
    expect(runs).toBe(2)
  } finally {
    await r.stop()
    await db.close()
    await rm(home, { recursive: true, force: true })
  }
})
