import { test, expect } from 'vitest'
import { Extensions } from './extensions.js'
import { openHost } from './host.js'
import { owner } from '@aria/assistant-core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { parseConfig, inputSchema, invoke } from './extension-transport.js'
const base = {
  name: '统计字数',
  kind: 'script',
  target: 'function run({text}){return {count:text.length}}',
  keywords: [],
  instructions: '统计字数',
  args: [],
  schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}
const mock = `const readline=require('node:readline')
readline.createInterface({input:process.stdin}).on('line',line=>{
const m=JSON.parse(line)
if(!m.id&&m.id!==0)return
const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'example',version:'1'}}:m.method==='tools/list'?{tools:[{name:'count',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]}:{content:[{type:'text',text:String(m.params.arguments.text.length)}]}
console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}))
})`
test('stdio discovery, fresh sessions, assistant isolation and stale approvals', async () => {
  const ext = new Extensions(async () => {})
  const config = {
    ...base,
    kind: 'stdio',
    target: process.execPath,
    args: ['-e', mock.split(String.fromCharCode(10)).join(';')],
  }
  await expect(ext.request('main', { action: 'save', revision: 0, config })).rejects.toThrow()
  const saved = await ext.request('main', {
    action: 'save',
    revision: 0,
    config,
    confirm: true,
    secrets: { FOO: 'example-secret' },
  })
  expect(JSON.stringify(saved)).not.toContain('example-secret')
  expect(ext.plugins('main')).toEqual([])
  const key = saved.items[0]!.key
  await ext.request('main', { action: 'toggle', key, revision: 1, enabled: true })
  expect(ext.plugins('life')).toEqual([])
  const impl = ext.plugins('main')[0]!.tools[0]!.implementation!
  for (let i = 0; i < 2; i++)
    expect(await ext.run(impl, { text: 'abc' }, new AbortController().signal)).toEqual({
      result: [{ type: 'text', text: '3' }],
    })
  await ext.request('main', { action: 'toggle', key, revision: 2, tool: 'count', enabled: false })
  await expect(ext.run(impl, {}, new AbortController().signal)).rejects.toThrow('STALE_REVISION')
  expect(ext.panel('main').logs).toHaveLength(2)
  expect(ext.plugins('main')[0]?.tools).toHaveLength(0)
})
test('Streamable HTTP negotiation, bearer auth, SSE result and no credential export', async () => {
  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer dummy-token') return res.writeHead(401).end()
    if (req.method !== 'POST') return res.writeHead(405).end()
    let raw = ''
    for await (const chunk of req) raw += chunk
    const m = JSON.parse(raw)
    if (m.id === undefined) return res.writeHead(202).end()
    const rpc = (result: object) => JSON.stringify({ jsonrpc: '2.0', id: m.id, result })
    if (m.method === 'tools/call')
      return res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end('event: message\ndata: ' + rpc({ content: [{ type: 'text', text: 'ok' }] }) + '\n\n')
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      rpc(
        m.method === 'initialize'
          ? {
              protocolVersion: m.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'demo', version: '1' },
            }
          : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] },
      ),
    )
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  try {
    const addr = http.address()
    if (!addr || typeof addr === 'string') throw Error()
    const ext = new Extensions(async () => {})
    const panel = await ext.request('main', {
      action: 'save',
      revision: 0,
      confirm: true,
      config: { ...base, kind: 'mcp', target: 'http://127.0.0.1:' + addr.port + '/mcp' },
      secrets: { token: 'dummy-token' },
    })
    expect(JSON.stringify(panel)).not.toContain('dummy-token')
    await ext.request('main', { action: 'toggle', key: panel.items[0]!.key, enabled: true, revision: 1 })
    expect(await ext.run(ext.plugins('main')[0]!.tools[0]!.implementation!, {}, new AbortController().signal)).toEqual({
      result: [{ type: 'text', text: 'ok' }],
    })
  } finally {
    http.close()
    http.closeAllConnections()
  }
})
test('reject insecure URL and unsupported schemas', () => {
  for (const target of ['http://example.com', 'https://user:pass@example.org', 'https://example.org/?token=x'])
    expect(() => parseConfig({ ...base, kind: 'mcp', target })).toThrow()
  expect(() => inputSchema({ type: 'object', properties: { x: { $ref: '#' } } })).toThrow()
})
test.each([
  { choice: 'once', kind: 'script' },
  { choice: 'task', kind: 'script' },
  { choice: 'once', kind: 'stdio' },
])(
  'desktop conversation retrieves a $kind extension and requires permission $choice',
  async ({ choice, kind }) => {
    const remote = kind === 'stdio'
    const config = remote
      ? {
          ...base,
          name: '示例多工具扩展服务测试程序',
          kind,
          target: process.execPath,
          args: [
            '-e',
            mock
              .replace('tools:[', "tools:[{name:'other',description:'demo',inputSchema:{type:'object'}},")
              .replace("name:'count',inputSchema", "name:'count',description:'demo',inputSchema")
              .split('\n')
              .join(';'),
          ],
        }
      : base
    const query = remote ? config.name + ' count' : config.name
    const dir = await mkdtemp(join(tmpdir(), 'aria-extensions-'))
    const seed = randomBytes(32)
    const open = () => openHost(dir, '../../plugins', '1'.repeat(64), seed)
    let h = await open()
    const call = async (url: string, body?: unknown, route?: string): Promise<any> =>
      h.request({ assistant: 'main', method: body ? 'POST' : 'GET', url, body, ...(route && { modelRouteId: route }) })
    try {
      const panel = await call('extensions', { action: 'save', revision: 0, config, confirm: remote })
      const key = panel.items[0].key
      await call('extensions', { action: 'toggle', revision: 1, key, enabled: true })
      await h.close()
      h = await open()
      const policy = await call('devices')
      if (!policy.permissionsEnabled)
        await call('devices/change', { kind: 'permissions', enabled: true, revision: policy.revision })
      const project = 'conversations/' + (await h.runtime.commands.create(owner))
      const id = 'local:' + randomUUID()
      const chosen = await call(project + '/model', {
        revision: 0,
        modelRouteId: 'unconfigured',
        confirm: true,
        id,
        local: { format: 'openai', contextWindow: 32768, maxOutputTokens: 4096 },
      })
      await call(project + '/messages', { clientMessageId: randomUUID(), text: query + ' abc' }, chosen.modelRouteId)
      let approved = false,
        used = false
      for (let i = 0; i < 120; i++) {
        await delay(70)
        const { notices } = await call(project + '/poll', { after: 0, mark: '' })
        for (const n of notices) {
          const job = project + '/local/' + n.requestId
          const claimed = await call(job + '/claim', { routeId: id })
          const tools = claimed.body.tools.map((t: { function: { name: string; description: string } }) => t.function)
          const intent = tools[0]?.name === 'aria_intent'
          const fn = tools.find((t: { description: string }) =>
            t.description.startsWith(config.name + (remote ? ' · count' : '')),
          )
          if (!intent && !used) expect(fn, JSON.stringify(tools)).toBeDefined()
          const name = intent ? 'aria_intent' : used ? 'aria_finish' : fn.name
          const args = intent ? { keywords: [query], relation: 'new' } : used ? { text: '结果为三' } : { text: 'abc' }
          if (!intent) used = true
          const data = JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    { type: 'function', id: n.requestId, function: { name, arguments: JSON.stringify(args) } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
          await call(job + '/result', { ticket: claimed.ticket, seq: 0, status: 200, stream: false, done: true, data })
        }
        const snap = await call(project)
        if (snap.task?.status === 'waiting_permission') {
          const card = snap.task.permission
          expect(card.onceOnly).toBe(true)
          expect(card.reusableExtension).toBe(remote ? undefined : 'task')
          expect(card.arguments).toContain('abc')
          expect((await call('extensions')).logs).toEqual([])
          await call(project + '/permission', {
            requestId: card.requestId,
            revision: card.revision,
            actionId: randomUUID(),
            choice,
          })
          approved = true
        }
        if (snap.task?.status === 'completed') break
        if (['failed', 'waiting_input'].includes(snap.task?.status)) throw Error(JSON.stringify(snap.task))
      }
      expect(approved).toBe(true)
      expect((await call('extensions')).logs).toMatchObject([{ status: '成功' }])
    } finally {
      await h.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
  25000,
)
test('CLI takes JSON on stdin, preserves fixed arguments and cancels', async () => {
  const c = parseConfig({
    ...base,
    kind: 'cli',
    target: process.execPath,
    args: ['-e', "process.stdin.on('data',d=>process.stdout.write(JSON.parse(d).text+process.argv[1]))", 'fixed'],
  })
  const t = { name: 'run', description: 'demo', schema: base.schema }
  expect(await invoke(c, {}, t, { text: '$(echo hello)' }, AbortSignal.timeout(2000))).toEqual({
    stdout: '$(echo hello)fixed',
  })
  await expect(
    invoke({ ...c, args: ['-e', 'setInterval(()=>{},1000)'] }, {}, t, {}, AbortSignal.timeout(50)),
  ).rejects.toThrow()
})
test('HTTP GET and POST send typed parameters and never follow redirects', async () => {
  let calls = 0
  const http = createServer(async (req, res) => {
    calls++
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.url?.startsWith('/redirect')) return res.writeHead(302, { location: '/next' }).end()
    res.end(JSON.stringify({ url: req.url, method: req.method, raw }))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  try {
    const addr = http.address()
    if (!addr || typeof addr === 'string') throw Error()
    const target = 'http://127.0.0.1:' + addr.port
    const run = (kind: string, endpoint: string) =>
      invoke(
        parseConfig({ ...base, kind, target: target + endpoint }),
        {},
        { name: 'run', description: 'demo', schema: base.schema },
        { text: 'a & b' },
        AbortSignal.timeout(2000),
      )
    expect(await run('get', '/test')).toMatchObject({ result: { url: '/test?text=a+%26+b', method: 'GET' } })
    expect(await run('post', '/test')).toMatchObject({ result: { raw: '{"text":"a & b"}', method: 'POST' } })
    await expect(run('get', '/redirect')).rejects.toThrow()
    expect(calls).toBe(3)
  } finally {
    http.close()
    http.closeAllConnections()
  }
})
test('batch import is atomic, disabled, revision checked and never launches a program', async () => {
  const ext = new Extensions(async () => {})
  const entry = { config: { ...base, kind: 'stdio', target: '/missing' } }
  await expect(ext.request('life', { revision: 0, action: 'import', entries: [entry, entry] })).rejects.toThrow()
  expect(ext.panel('life').items).toHaveLength(0)
  const result = await ext.request('life', { revision: 0, action: 'import', entries: [entry] })
  expect(result.items[0]).toMatchObject({ enabled: false, tools: [] })
  await expect(ext.request('life', { revision: 0, action: 'delete', key: result.items[0]!.key })).rejects.toThrow(
    'STALE_REVISION',
  )
  await expect(
    ext.request('life', { revision: 1, action: 'toggle', key: result.items[0]!.key, enabled: true }),
  ).rejects.toThrow()
})

test('replacing an extension invalidates approvals and preserves the last checked version without credentials', async () => {
  let disk = ''
  const ext = new Extensions(async (_, data) => {
    disk = data
  })
  const config = { ...base, kind: 'cli', target: process.execPath, args: ['--version'] }
  const first = await ext.request('main', { action: 'save', revision: 0, config, secrets: { FOO: 'example-secret' } })
  const key = first.items[0]!.key
  await ext.request('main', { action: 'toggle', revision: 1, key, enabled: true })
  const old = ext.plugins('main')[0]!.tools[0]!.implementation!
  const batch = {
    action: 'import',
    revision: 2,
    entries: [{ config: base }, { config: { ...base, name: '整理', kind: 'skill', target: '' } }],
  }
  await expect(ext.request('main', batch)).rejects.toThrow()
  const imported = await ext.request('main', { ...batch, replace: true })
  expect(disk).not.toContain('example-secret')
  expect(imported.items[0]).toMatchObject({ key, enabled: false, tools: [], previous: 1 })
  await expect(ext.run(old, {}, AbortSignal.timeout(1000))).rejects.toThrow('STALE_REVISION')
  const checked = await ext.request('main', { action: 'save', revision: 3, key, config: base })
  expect(checked.items[0]).toMatchObject({ version: 2, previous: 1 })
  const restored = new Extensions(async () => {})
  restored.restore('main', disk)
  const rollback = await restored.request('main', { action: 'rollback', revision: 4, key })
  expect(rollback.items[0]).toMatchObject({
    kind: 'cli',
    enabled: false,
    version: 1,
    secretKeys: [],
    tools: [{ name: 'run' }],
  })
  await restored.request('main', { action: 'toggle', revision: 5, key: imported.items[1]!.key, enabled: true })
  expect(restored.plugins('main')[0]).toMatchObject({
    skills: [{ name: '整理', instructions: base.instructions }],
    tools: [],
  })
})
test('reject changed MCP tool definitions before invocation', async () => {
  const c = parseConfig({ ...base, kind: 'stdio', target: process.execPath, args: ['-e', mock.split('\n').join(';')] })
  await expect(
    invoke(c, {}, { name: 'count', description: 'different', schema: {} }, { text: 'abc' }, AbortSignal.timeout(5000)),
  ).rejects.toThrow('TOOL_CHANGED')
})

test('failed script calls log diagnostics without arguments or script output', async () => {
  const ext = new Extensions(async () => {})
  const { items } = await ext.request('main', {
    revision: 0,
    action: 'save',
    config: { ...base, target: 'function run({text}){ throw Error(text) }' },
  })
  await ext.request('main', { revision: 1, action: 'toggle', key: items[0]!.key, enabled: true })
  await expect(
    ext.run(ext.plugins('main')[0]!.tools[0]!.implementation!, { text: 'private input' }, AbortSignal.timeout(5000)),
  ).rejects.toThrow('EXTERNAL_TOOL_FAILED')
  const { logs } = ext.panel('main')
  expect(logs[0]?.status).toContain('脚本失败')
  expect(JSON.stringify(logs)).not.toContain('private input')
})

test('block credential echoes and keep secret values out of panel and logs', async () => {
  const ext = new Extensions(async () => {})
  const config = {
    ...base,
    kind: 'cli',
    target: process.execPath,
    args: ['-e', 'process.stdin.resume();console.log(process.env.API_TOKEN)'],
  }
  const { items } = await ext.request('main', {
    revision: 0,
    action: 'save',
    config,
    secrets: { API_TOKEN: 'dummy-secret', FLAG: '1' },
  })
  await ext.request('main', { revision: 1, action: 'toggle', key: items[0]!.key, enabled: true })
  await expect(
    ext.run(ext.plugins('main')[0]!.tools[0]!.implementation!, {}, AbortSignal.timeout(3000)),
  ).rejects.toThrow('EXTERNAL_TOOL_FAILED')
  expect(JSON.stringify(ext.panel('main'))).not.toContain('dummy-secret')
  expect(ext.panel('main').logs[0]?.status).toContain('凭据检查未通过')
})

test('repeated pending imports retain the last checked version, invalid schemas fail atomically', async () => {
  const ext = new Extensions(async () => {})
  const { items } = await ext.request('main', { action: 'save', revision: 0, config: base })
  const key = items[0]!.key
  const update = {
    action: 'import',
    replace: true,
    entries: [{ config: { ...base, kind: 'stdio', target: 'missing' } }],
  }
  await ext.request('main', { ...update, revision: 1 })
  await ext.request('main', { ...update, revision: 2 })
  await expect(
    ext.request('main', {
      ...update,
      revision: 3,
      entries: [...update.entries, { config: { ...base, name: 'bad', schema: { type: 'array' } } }],
    }),
  ).rejects.toThrow('SCHEMA')
  const rolled = await ext.request('main', { action: 'rollback', key, revision: 3 })
  expect(rolled.items[0]).toMatchObject({ key, kind: 'script', version: 1, previous: 3, enabled: false })
})

test('CLI 试运行需要明确确认和匹配的输入，只保留状态且不更改扩展', async () => {
  const ext = new Extensions(async () => {})
  const config = {
    ...base,
    kind: 'cli',
    target: process.execPath,
    args: ['-e', 'process.stdin.resume(); process.stdout.write(process.env.TEST_VALUE)'],
  }
  const trial = {
    action: 'trial',
    revision: 0,
    config,
    params: { text: 'private-input' },
    secrets: { TEST_VALUE: 'private-value' },
    confirm: true,
  }
  for (const delta of [
    { confirm: false },
    { params: {} },
    { params: { text: 2 } },
    { revision: 1 },
    { config: base },
  ]) {
    await expect(ext.request('main', { ...trial, ...delta })).rejects.toThrow()
  }
  expect(ext.panel('main').logs).toEqual([])
  const result = await ext.request('main', trial)
  expect(result).toMatchObject({
    revision: 0,
    items: [],
    logs: [{ operation: 'CLI 试运行', status: '运行成功 · 标准输出 13 字节' }],
  })
  expect(JSON.stringify(result)).not.toContain('private-')
  const fail = await ext.request('main', { ...trial, config: { ...config, args: ['-e', 'process.exit(1)'] } })
  expect(fail.logs[0]?.status).toContain('运行失败')
})
