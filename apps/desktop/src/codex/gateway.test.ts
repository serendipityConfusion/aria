import { expect, test } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { CodexSnapshot, CodexResources, CodexProject, ModelDraft } from '@aria/contracts'
import { Gateways } from './gateway.js'
import { validateSettings } from './resources.js'
import { openHost } from '../host.js'

test('网关只提供当前 Codex 模型明确支持的原生预设，保留原有 Responses 档位', () => {
  const gateway = {
    id: 'g',
    name: 'test',
    format: 'openai' as const,
    baseUrl: 'https://test.invalid',
    model: 'demo',
    effort: '',
  }
  const catalog: CodexResources = {
    gateways: [gateway],
    account: null,
    provider: 'mock',
    defaultModel: 'other',
    defaultEffort: '',
    models: [
      { id: 'demo', label: 'demo', efforts: ['ultra'], defaultEffort: '' },
      { id: 'other', label: 'other', efforts: ['persistent'], defaultEffort: '' },
    ],
    skills: [],
    servers: [],
    warnings: [],
  }
  const choose = (effort: string) => validateSettings({ model: 'demo', gateway, effort, disabled: [] }, catalog)
  expect(choose('ultra').effort).toBe('ultra')
  expect(choose('max').effort).toBe('max')
  expect(() => choose('persistent')).toThrow('CODEX_SETTINGS')
  catalog.models[0]!.efforts.push('persistent')
  expect(choose('persistent').effort).toBe('persistent')
  expect(() => choose('disabled')).toThrow('CODEX_SETTINGS')
  catalog.models = []
  expect(() => choose('ultra')).toThrow('CODEX_SETTINGS')
})

test.skipIf(!process.env.ARIA_TEST_CODEX_BIN)(
  '本机模型通过真实 Codex 浏览项目，复用授权与续聊，网关变更时拒绝回退',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-gateway-')))
    const codexHome = join(home, 'codex')
    const path = join(home, 'project')
    const data = join(home, 'data')
    await Promise.all([codexHome, path, data].map((p) => mkdir(p)))
    await writeFile(join(path, 'proof.txt'), 'READ_THIS_789')
    const requests: any[] = []
    const headers: (string | undefined)[] = []
    const mock = createServer(async (req, res) => {
      if (req.url !== '/coding/v1/responses') return res.writeHead(404).end()
      let raw = ''
      for await (const b of req) raw += b
      const body = JSON.parse(raw)
      const n = requests.push(body)
      headers.push(req.headers.authorization)
      const id = 'resp_' + n
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (type: string, fields: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
      emit('response.created', { response: { id, status: 'in_progress', output: [] } })
      const item =
        n <= 2
          ? {
              type: 'function_call',
              id: 'fc_' + n,
              call_id: 'call_' + n,
              name: n === 1 ? 'aria_probe' : 'exec_command',
              arguments: JSON.stringify(n === 1 ? { value: 'ok' } : { cmd: 'cat proof.txt', login: false }),
            }
          : {
              type: 'message',
              id: 'msg_' + n,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: '分析完成', annotations: [] }],
            }
      emit('response.output_item.added', { output_index: 0, item })
      emit('response.output_item.done', { output_index: 0, item })
      emit('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    })
    mock.listen(0, '127.0.0.1')
    await once(mock, 'listening')
    const addr = mock.address()
    if (!addr || typeof addr === 'string') throw Error()
    const gatewayOrigin = 'http://127.0.0.1:' + addr.port
    const key = randomBytes(32)
    const open = () =>
      openHost(data, '../../plugins', '1'.repeat(64), key, {
        binary: process.env.ARIA_TEST_CODEX_BIN!,
        home,
        codexHome,
      })
    let host = await open()
    const request = <T = CodexSnapshot>(url: string, body: object, project?: string) =>
      host.request({ assistant: 'main', method: 'POST', url: 'agent/' + url, body }, project) as Promise<T>
    const localId = randomUUID(),
      version = randomUUID()
    const profile = {
      format: 'openai',
      baseUrl: gatewayOrigin + '/coding/v1/',
      name: 'codeProxy',
      model: 'gpt-6.3-astra',
      contextWindow: 64000,
      maxOutputTokens: 4096,
      apiKey: 'test-only-credential',
      reasoningEffort: 'max',
    }
    const draft = { localId, version, profile, models: [{ model: 'extra', binding: randomUUID() }] }
    const save = (next: object, expected?: string) =>
      host.request({ assistant: 'main', url: 'drafts', method: 'POST', body: { localId, next, expected } })
    try {
      await save(draft)
      const { grant } = await request<CodexProject>('project', {}, path)
      const { id } = await request('create', { grant, confirm: true })
      const resources = await request<CodexResources>('resources', { id })
      expect(resources.gateways?.map((x) => x.model)).toEqual(['gpt-6.3-astra', 'extra'])
      expect(JSON.stringify(resources)).not.toContain(profile.apiKey)
      const gateway = resources.gateways![0]!
      const settings = { model: gateway.model, gateway, effort: '', disabled: [], permissions: 'read-only' }
      await expect(
        request('configure', { id, revision: 0, settings: { ...settings, gateway: { ...gateway, id: 'bogus' } } }),
      ).rejects.toThrow()
      const configured = await request('configure', { id, revision: 0, settings })
      expect(configured.settings?.gateway).toEqual(gateway)
      expect(requests).toHaveLength(0)
      await expect(
        request('probeGateway', { id, gateway: gateway.id, gatewayOrigin: 'https://other.invalid' }),
      ).rejects.toThrow()
      await request('probeGateway', { id, gateway: gateway.id, gatewayOrigin })
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).not.toMatch(/proof.txt|READ_THIS|aria-gateway-|AGENTS.md/)
      expect(requests[0].tools.map((t: any) => t.name)).toEqual(['aria_probe'])
      const send = async (revision: number, text: string) => {
        let s = await request('send', { id, revision, messageId: randomUUID(), text, gatewayOrigin })
        while (s.status === 'starting' || s.status === 'running')
          s = (await request('poll', { id, revision: s.revision })) ?? s
        expect(s.status, JSON.stringify(s.entries)).toBe('completed')
        return s
      }
      await expect(
        request('send', { id, revision: configured.revision, messageId: randomUUID(), text: '错误目标' }),
      ).rejects.toThrow()
      const result = await send(configured.revision, '第一轮读取项目')
      expect(result.settings?.gateway?.id).toBe(gateway.id)
      expect(JSON.stringify(result)).not.toContain(profile.apiKey)
      expect(requests).toHaveLength(3)
      expect(result.effectiveEffort).toBe('max')
      const tools = [requests[1].tools, ...requests[1].input.filter((i: any) => i.type === 'additional_tools')]
      expect(JSON.stringify(tools)).toContain('exec_command')
      expect(requests[1]).toMatchObject({
        model: profile.model,
        stream: true,
        store: false,
        reasoning: { effort: 'max' },
        max_output_tokens: 4096,
      })
      expect(
        requests[2].input.some(
          (i: any) => i.type === 'function_call_output' && JSON.stringify(i).includes('READ_THIS_789'),
        ),
      ).toBe(true)
      await host.close()
      host = await open()
      const restored = await request('poll', { id })
      expect(restored.effectiveEffort).toBe('max')
      await expect(
        request('configure', { id, revision: restored.revision, settings: { model: '', effort: '', disabled: [] } }),
      ).rejects.toThrow()
      const adjusted = await request('configure', {
        id,
        revision: restored.revision,
        settings: { ...settings, effort: 'high' },
      })
      expect(adjusted.settings?.gateway).toEqual(gateway)
      const next = await send(adjusted.revision, '继续')
      expect(requests).toHaveLength(4)
      expect(requests[3].reasoning?.effort).toBe('high')
      expect(next.effectiveEffort).toBe('high')
      expect(JSON.stringify(requests[3])).toContain('第一轮读取项目')
      expect(headers).toEqual(Array(4).fill('Bearer ' + profile.apiKey))
      expect(JSON.stringify(requests)).not.toContain(profile.apiKey)
      await expect(readFile(join(codexHome, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      const fork = await request('fork', { id, revision: next.revision, gatewayOrigin })
      const branch = await request('poll', { id: fork.id })
      expect(branch.settings?.gateway).toEqual(gateway)
      await expect(request('copyFork', { id: fork.id, revision: branch.revision, confirm: true })).rejects.toThrow(
        'FORBIDDEN',
      )
      await save(
        {
          ...draft,
          binding: version,
          version: randomUUID(),
          profile: { ...profile, baseUrl: 'https://other.invalid/v1' },
        },
        version,
      )
      await expect(
        request('send', { id, gatewayOrigin, revision: next.revision, messageId: randomUUID(), text: '不发送' }),
      ).rejects.toThrow('CODEX_GATEWAY_CHANGED')
      expect(requests).toHaveLength(4)
    } finally {
      await host.close()
      mock.closeAllConnections()
      mock.close()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  45000,
)

const saved = (overrides: Partial<ModelDraft> = {}) => ({
  localId: randomUUID(),
  version: randomUUID(),
  profile: {
    baseUrl: 'https://gateway.invalid/v1',
    format: 'openai-responses' as const,
    model: 'demo',
    name: 'test',
    proxy: '',
    maxOutputTokens: 4096,
    contextWindow: 32000,
    apiKey: 'fixture-only',
    ...overrides,
  },
})

test('只列出可直连的本机模型，改凭据、移除或换模型会使原绑定失效', async () => {
  const draft = saved()
  const drafts = [
    draft,
    saved({ format: 'codex' }),
    saved({ format: 'anthropic' }),
    saved({ proxy: 'https://proxy.invalid' }),
    saved({ baseUrl: 'https://user:pwd@example.invalid' }),
    saved({ baseUrl: 'https://example.invalid?api_key=fixture-only' }),
    saved({ baseUrl: 'file:///invalid' }),
    saved({ contextWindow: 1024 }),
    saved({ apiKey: 'a\nb' }),
  ]
  const gateways = new Gateways(async () => drafts, randomBytes(32))
  const models = await gateways.list()
  expect(models.map((g) => g.format)).toEqual(['openai-responses', 'codex'])
  expect(JSON.stringify(models)).not.toContain('fixture-only')
  const id = models[0]!.id
  const origin = new URL(draft.profile.baseUrl).origin
  draft.profile.apiKey = 'replacement'
  await expect(gateways.check(id, origin)).rejects.toThrow('CODEX_GATEWAY_CHANGED')
  draft.profile.apiKey = 'fixture-only'
  draft.profile.model = 'other'
  await expect(gateways.check(id, origin)).rejects.toThrow('CODEX_GATEWAY_CHANGED')
  drafts.shift()
  await expect(gateways.check(id, origin)).rejects.toThrow('CODEX_GATEWAY_CHANGED')
})

test('诊断只发送一个固定请求，拒绝重定向、非流式结果和不完整的工具调用', async () => {
  const seen: string[] = []
  let status = 200
  let mime = 'text/event-stream'
  let response = ''
  const server = createServer((req, res) => {
    seen.push(req.url!)
    res.writeHead(status, { 'content-type': mime, location: '/other' }).end(response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  const origin = 'http://127.0.0.1:' + addr.port
  const draft = saved({ baseUrl: origin + '/v1' })
  const gateways = new Gateways(async () => [draft], randomBytes(32))
  const [model] = await gateways.list()
  const probe = () => gateways.probe(model!.id, origin)
  try {
    const item = { type: 'function_call', name: 'aria_probe', arguments: '{"value":"ok"}', call_id: 'fc_1' }
    const done = 'data: ' + JSON.stringify({ type: 'response.output_item.done', item }) + '\r\n\r\n'
    const complete =
      'data: ' +
      JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [item] } }) +
      '\r\n\r\n'
    for (const [code, expected] of [
      [307, 'REDIRECT'],
      [400, 'REQUEST'],
      [404, 'PATH'],
      [401, 'AUTH'],
      [403, 'AUTH'],
      [429, 'LIMIT'],
      [502, 'SERVER'],
    ] as const) {
      status = code
      await expect(probe()).rejects.toThrow('CODEX_GATEWAY_' + expected)
    }
    status = 200
    mime = 'application/json'
    response = complete
    await expect(probe()).rejects.toThrow('CODEX_GATEWAY_PROTOCOL')
    mime = 'text/event-stream; charset=utf-8'
    for (const invalid of [
      done,
      complete.replace('aria_probe', 'other'),
      complete.replace('ok', 'wrong'),
      done + complete.replace('"completed"', '"failed"'),
      'data: bad\n\n',
    ]) {
      response = invalid
      await expect(probe()).rejects.toThrow('CODEX_GATEWAY_TOOLS')
    }
    response = complete
    await expect(probe()).resolves.toEqual({ ok: true })
    expect(seen).toEqual(Array(14).fill('/v1/responses'))
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('转发只允许当前会话和模型，丢弃 CLI 身份、缓存和计费偏好，配置移除立即生效', async () => {
  const requests: { headers: Record<string, unknown>; body: Record<string, unknown> }[] = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    requests.push({ headers: req.headers, body: JSON.parse(data) })
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  const drafts = [saved({ baseUrl: 'http://127.0.0.1:' + addr.port + '/v1' })]
  const gateways = new Gateways(async () => drafts, randomBytes(32))
  const [model] = await gateways.list()
  const relay = await gateways.open(model!)
  try {
    const reported: string[] = []
    relay.observeNextEffort((level) => reported.push(level))
    expect(JSON.stringify(relay)).not.toContain('fixture-only')
    const url = relay.config.match(/base_url="([^"]+)"/)![1] + '/responses'
    const send = async (model = 'demo', token = relay.token) => {
      const result = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'x-user': 'test-user' },
        body: JSON.stringify({
          model,
          stream: true,
          store: true,
          reasoning: { effort: 'medium' },
          client_metadata: {},
          service_tier: 'priority',
          prompt_cache_key: 'test-cache',
          input: [],
          tools: [{ type: 'function', name: 'example' }],
        }),
      })
      await result.text()
      return result.status
    }
    expect(await send('demo', 'wrong')).toBe(403)
    expect(await send('other')).toBe(400)
    expect(reported).toEqual([])
    expect(requests).toHaveLength(0)
    expect(await send()).toBe(200)
    expect(reported).toEqual(['medium'])
    expect(relay.failure()).toBe('')
    expect(requests[0]!.body).toEqual({
      model: 'demo',
      stream: true,
      store: false,
      reasoning: { effort: 'medium' },
      input: [],
      tools: [{ type: 'function', name: 'example' }],
      max_output_tokens: 4096,
    })
    expect(requests[0]!.headers.authorization).toBe('Bearer fixture-only')
    expect(requests[0]!.headers['x-user']).toBeUndefined()
    drafts.pop()
    expect(await send()).toBe(400)
    expect(relay.failure()).toBe('CODEX_GATEWAY_CHANGED')
    expect(requests).toHaveLength(1)
  } finally {
    relay.close()
    server.closeAllConnections()
    server.close()
  }
})

test('转发区分上游状态和网络错误，诊断不暴露响应正文、凭据或地址', async () => {
  let status = 503
  const server = createServer((_req, res) => {
    if (status !== 200) return res.writeHead(status).end('private upstream text')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {}\n\n')
    setTimeout(() => res.destroy(), 50)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  const draft = saved({ baseUrl: 'http://127.0.0.1:' + addr.port + '/v1' })
  const gateways = new Gateways(async () => [draft], randomBytes(32))
  const [model] = await gateways.list()
  const relay = await gateways.open(model!)
  const send = async () => {
    const res = await fetch(relay.config.match(/base_url="([^"]+)"/)![1] + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + relay.token },
      body: JSON.stringify({ model: 'demo', stream: true, input: [] }),
    })
    if (status === 200) await expect(res.text()).rejects.toThrow()
    else {
      expect(res.status).toBe(400)
      expect(await res.text()).toBe('')
    }
    return relay.failure()
  }
  try {
    expect(await send()).toBe('CODEX_GATEWAY_SERVER')
    expect(relay.detail()).toBe('HTTP 503')
    status = 401
    expect(await send()).toBe('CODEX_GATEWAY_AUTH')
    expect(relay.detail()).toBe('HTTP 401')
    status = 200
    expect(await send()).toBe('CODEX_GATEWAY_NETWORK')
    expect(relay.detail()).toBe('UND_ERR_SOCKET')
    status = 503
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    expect(await send()).toBe('CODEX_GATEWAY_NETWORK')
    expect(relay.detail()).toBe('ECONNREFUSED')
  } finally {
    relay.close()
    server.closeAllConnections()
    server.close()
  }
})
