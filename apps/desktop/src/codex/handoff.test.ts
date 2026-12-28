import { draftFixture } from '../draft-fixture.js'
import { test, expect, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexSnapshot, CodexResources, HandoffPreview, HandoffStatus, ModelChoice } from '@aria/contracts'
import { openHost } from '../host.js'
import { Mac, root, identity } from './mac-fixture.js'
import { owner } from '@aria/assistant-core'

test.skipIf(!process.env.ARIA_TEST_CODEX_BIN)(
  '真实 CLI 交接到本机和独立配置，首轮才向指定上游发送，沿用读取范围且不转发旧资料',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-handoff-native-')))
    const data = join(home, 'data'),
      codexHome = join(home, 'native'),
      isolated = join(data, 'codex-agent')
    for (const path of [data, codexHome, isolated]) await mkdir(path, { mode: 0o700 })
    const sent: { path: string; body: string }[] = []
    let browser = 0
    const server = createServer(async (req, res) => {
      if (!req.url?.endsWith('/responses')) {
        if (req.url?.includes('authorize')) browser++
        return res.writeHead(404).end()
      }
      let body = ''
      for await (const chunk of req) body += chunk
      const n = sent.push({ path: req.url, body })
      const item = {
        type: 'message',
        id: 'msg_' + n,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '完成', annotations: [] }],
      }
      const response = { id: 'resp_' + n, status: 'completed', output: [item] }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ])
        res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error()
    const origin = 'http://127.0.0.1:' + addr.port
    for (const dir of [codexHome, isolated])
      await writeFile(
        join(dir, 'config.toml'),
        `model = "gpt-5.4"
model_provider = "mock"
[model_providers.mock]
name = "Mock"
base_url = "${origin}/${dir === codexHome ? 'local' : 'aria'}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
`,
      )
    const mac = new Mac()
    const seed = randomBytes(32)
    const open = () =>
      openHost(data, '../../plugins', mac.publicKey, seed, {
        binary: process.env.ARIA_TEST_CODEX_BIN!,
        home,
        codexHome,
      })
    let host = await open()
    const request = <T = CodexSnapshot>(url: string, body: object) =>
      host.request({ url, body, assistant: 'main', method: 'POST' }) as Promise<T>
    const paths = new Set<string>()
    let from: { engine: string; conversationId: string }
    const transfer = async (to: ModelChoice, expected: string, text: string, personal?: object) => {
      const before = sent.length
      const proposal = { from, to: before === 0 ? { ...to, providerId: 'codex:aria' } : to, strategy: 'summary' }
      const preview = await request<HandoffPreview>('handoff/preview', proposal)
      expect(preview.recipient).toContain(origin)
      expect(preview.scope).toEqual({
        state: 'selected',
        directories: [{ alias: root.alias, path: '' }],
        target: 'codex-read-only',
        tools: ['files.read', 'files.search'],
      })
      const input = { ...proposal, revision: preview.revision, actionId: randomUUID(), confirm: true }
      const status = await request<HandoffStatus>('handoff/start', input)
      expect(status.delivery).toBe('ready')
      const id = status.to!.conversationId
      if (before === 0) {
        await host.close()
        host = await open()
        const prior = await request('agent/poll', { id, revision: -1 })
        expect(prior.profile).toBe('aria')
        const change = { from: status.to, retarget: status.handoffId, to, strategy: 'summary' }
        const next = await request<HandoffPreview>('handoff/preview', change)
        expect(next.text).toBe(preview.text)
        expect(next.scope).toEqual(preview.scope)
        await request('handoff/start', { ...change, revision: next.revision, actionId: randomUUID(), confirm: true })
        const updated = await request('agent/poll', { id, revision: prior.revision })
        expect(updated.profile).toBe('local')
        expect(updated.path).toBe(prior.path)
      }
      const target = await request('agent/poll', { id, revision: -1 })
      expect(target.canResume).toBe(false)
      expect(target.settings?.permissions).toBe('read-only')
      expect(target.fileScope).toMatchObject({
        state: 'selected',
        directories: [{ rootId: root.id, path: '', identity }],
      })
      expect(JSON.stringify(preview)).not.toContain(identity)
      expect(mac.requests).toHaveLength(0)
      expect(target.approvals).toEqual([])
      expect(paths.has(target.path)).toBe(false)
      paths.add(target.path)
      expect(sent).toHaveLength(before)
      const message = { id, text, revision: target.revision, messageId: randomUUID(), ...(personal && { personal }) }
      let s = await request('agent/send', message)
      while (['starting', 'running'].includes(s.status))
        s = (await request('agent/poll', { id, revision: s.revision })) ?? s
      expect(s.status, JSON.stringify(s.entries)).toBe('completed')
      expect(sent).toHaveLength(before + 1)
      const last = sent.at(-1)!
      expect(last.path).toBe('/' + expected + '/responses')
      expect(last.body).toContain(text)
      expect(last.body).toContain('最初请求')
      expect(last.body).not.toContain('源目录私有')
      expect(last.body).not.toContain('来源一次性引用')
      if (before === 0) {
        expect(last.body).toContain('初始交接请求')
        expect(last.body).toContain('本次引用资料')
      } else {
        expect(last.body).not.toContain('初始交接请求')
        expect(last.body).not.toContain('本次引用资料')
      }
      expect(JSON.stringify(s)).not.toContain('初始交接请求')
      from = { engine: 'codex', conversationId: id }
      return id
    }
    try {
      // Drive a real local conversation and satisfy the model broker in memory.
      // Neither the direct draft nor its private response belongs to the new engine.
      const main = host.runtime.modelFor(owner.assistantId)
      const panel = await host.runtime.modelSettings.list(owner)
      const { conversationId, conversationModel } = await host.runtime.modelSettings.select(owner, {
        id: 'local:' + randomUUID(),
        revision: panel.revision,
        confirm: true,
        modelRouteId: main.modelRouteId,
        local: { format: 'openai', contextWindow: 8192, maxOutputTokens: 1024 },
      })
      const scope = { ...owner, conversationId }
      const unsubscribe = host.runtime.localModels.subscribe(scope, async (notice) => {
        if (notice.cancelled) return
        const path = 'conversations/' + conversationId + '/local/' + notice.requestId
        const job = await request<{ ticket: string; body: { tools: unknown } }>(path + '/claim', {
          routeId: notice.routeId,
        })
        const intent = JSON.stringify(job.body.tools).includes('aria_intent')
        const fn = intent
          ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
          : { name: 'aria_finish', arguments: JSON.stringify({ text: '源目录私有' }) }
        const data = JSON.stringify({
          choices: [
            { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
          ],
        })
        await request(path + '/result', { ticket: job.ticket, seq: 0, data, done: true, status: 200, stream: false })
      })
      const [sourceRef] = await request<{ id: string; version: string }[]>('personal', {
        action: 'save',
        entry: { kind: 'profile', text: '来源一次性引用', pinned: false },
      })
      await host.request({
        assistant: 'main',
        url: 'conversations/' + conversationId + '/messages',
        method: 'POST',
        modelRouteId: conversationModel.modelRouteId,
        body: {
          text: '初始交接请求',
          clientMessageId: randomUUID(),
          personal: [{ id: sourceRef!.id, version: sourceRef!.version }],
        },
      })
      await vi.waitFor(
        async () => expect((await host.runtime.queries.snapshot(scope)).task?.status).toBe('completed'),
        { timeout: 10000 },
      )
      unsubscribe()
      host.runtime.acceptDevice(mac)
      await vi.waitFor(async () => expect((await host.runtime.devices.status(owner)).device?.online).toBe(true))
      await host.runtime.devices.selectDirectory(
        owner,
        {
          revision: (await host.runtime.devices.status(owner)).revision,
          version: 0,
          forConversation: true,
          confirm: true,
          directory: { rootId: root.id, path: '', identity },
        },
        conversationId,
      )
      from = { engine: 'direct', conversationId }
      await expect(
        host.request({
          url: 'handoff/preview',
          method: 'POST',
          assistant: 'life',
          body: { from, to: { providerId: 'codex:local', model: '' }, strategy: 'summary' },
        }),
      ).rejects.toThrow('NOT_FOUND')
      const [item] = await request<{ id: string; version: string }[]>('personal', {
        action: 'save',
        entry: { kind: 'profile', text: '本次引用资料', pinned: false },
      })
      await transfer({ providerId: 'codex:local', model: '' }, 'local', '本机接手', [
        { id: item!.id, version: item!.version },
      ])
      const id = await transfer({ providerId: 'codex:aria', model: '' }, 'aria', '独立接手')
      for (const name of ['one', 'two']) {
        await request(
          'drafts',
          draftFixture({
            profile: {
              format: 'openai-responses',
              model: 'gpt-5.4',
              name,
              baseUrl: origin + '/' + name,
              contextWindow: 64000,
              maxOutputTokens: 2048,
              apiKey: 'test-only',
            },
          }),
        )
      }
      expect(await request<CodexResources>('agent/resources', { id })).not.toHaveProperty('gateways')
      await transfer({ providerId: 'codex:local', model: '' }, 'local', '切回本机')
      const [draft] = (await host.request({ assistant: 'main', method: 'GET', url: 'drafts' })) as {
        localId: string
        binding: string
      }[]
      const to = { providerId: 'local:' + draft!.localId, binding: 'local:' + draft!.binding, model: 'gpt-5.4' }
      const proposal = { from, to, strategy: 'summary', inline: true }
      const preview = await request<HandoffPreview>('handoff/preview', proposal)
      const result = await request<HandoffStatus>('handoff/start', {
        ...proposal,
        revision: preview.revision,
        actionId: randomUUID(),
        confirm: true,
      })
      const direct = await host.runtime.queries.snapshot({ ...owner, conversationId: result.to!.conversationId })
      expect(direct.fileScope).toEqual((await host.runtime.queries.snapshot(scope)).fileScope)
      expect(mac.requests).toHaveLength(0)
      expect(browser).toBe(0)
    } finally {
      await host.close()
      server.close()
      server.closeAllConnections()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  120000,
)
