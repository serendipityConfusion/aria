import { randomBytes, randomUUID, generateKeyPairSync, sign, createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, realpath, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect, vi } from 'vitest'
import type { CodexSnapshot } from '@aria/contracts'
import { openHost } from '../host.js'

const root = { id: 'a'.repeat(32), alias: '周报' }
const identity = 'd'.repeat(64)
class Mac extends EventEmitter {
  keys = generateKeyPairSync('ed25519')
  publicKey = this.keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
  requests: any[] = []
  readyState = 1
  terminate() {
    this.readyState = 3
    this.emit('close')
  }
  close() {
    this.terminate()
  }
  ping() {
    this.emit('pong')
  }
  pause() {}
  resume() {}
  send(data: string) {
    const m = JSON.parse(data)
    const reply = (obj: object) => queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify(obj)), false))
    const ref = {
      callId: m.callId,
      attempt: m.attempt,
      requestId: m.requestId,
      revision: m.revision,
      deviceId: m.deviceId,
    }
    const v = '1.0.0'
    if (m.type === 'challenge')
      reply({
        type: 'hello',
        name: '模拟 Mac',
        tool: 'reports.read',
        version: v,
        root,
        additional: [],
        directoryVersion: v,
        conversationDirectoryVersion: v,
        fileWriteVersion: v,
        filesVersion: v,
        fileMetadataVersion: v,
        calendarVersion: v,
        systemCalendar: true,
        publicKey: this.publicKey,
        signature: sign(null, Buffer.from('aria-v1|' + m.nonce), this.keys.privateKey).toString('hex'),
      })
    if (m.type === 'policy') reply({ type: 'synced', syncId: m.syncId, revision: m.revision })
    if (m.type === 'directories')
      reply({ ...ref, type: 'directories', code: 'OK', page: { names: [], identity, more: false } })
    if (['read', 'write', 'calendar'].includes(m.type)) this.requests.push(m)
    if (m.type === 'read') reply({ ...ref, type: 'result', code: 'OK', text: '私有正文-2739' })
    if (m.type === 'write')
      reply({
        ...ref,
        type: 'result',
        code: 'OK',
        bytes: Buffer.byteLength(m.write.text),
        digest: createHash('sha256').update(m.write.text).digest('hex'),
      })
    if (m.type === 'calendar')
      reply({
        ...ref,
        type: 'calendarResult',
        ...(m.mode === 'probe' ? { code: 'FREE', start: m.params.start } : { code: 'OK', receiptId: 'aria-check-791' }),
      })
  }
}

test.skipIf(!process.env.ARIA_TEST_CODEX_BIN).each(['local', 'aria'] as const)(
  '真实 CLI %s 同轮读文件、确认写入、预检和确认日程，无二次路由或接收方泄露',
  async (profile) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-device-cli-')))
    const codexHome = join(home, 'codex'),
      data = join(home, 'data')
    await mkdir(data)
    const selectedHome = profile === 'aria' ? join(data, 'codex-agent') : codexHome
    await mkdir(selectedHome, { mode: 0o700 })
    const mac = new Mac()
    const requests: any[] = []
    const calls: [string, Record<string, unknown>][] = [
      ['aria_files_read', { relativePath: 'report.txt' }],
      ['aria_files_write', { relativePath: 'report.txt', mode: 'append', content: '补充' }],
      ['aria_calendar_create', { title: '周报', start: '2099-03-01T14:00', duration: 60 }],
    ]
    const server = createServer(async (req, res) => {
      if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
      let raw = ''
      for await (const part of req) raw += part
      const n = requests.push(JSON.parse(raw))
      const id = 'resp_' + n
      const call = calls[n - 1]
      const marker = raw.match(/<!--aria-[a-f0-9]+:/)?.[0]
      const item = call
        ? {
            type: 'function_call',
            id: 'fc_' + n,
            call_id: 'call_' + n,
            name: call[0],
            arguments: JSON.stringify(call[1]),
          }
        : {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            id: 'msg_' + n,
            content: [
              {
                type: 'output_text',
                text: '处理完成' + (marker ? '\n' + marker + 'preference:我喜欢简短的回复-->' : ''),
                annotations: [],
              },
            ],
          }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (type: string, fields: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
      emit('response.created', { response: { id, status: 'in_progress', output: [] } })
      emit('response.output_item.added', { output_index: 0, item })
      emit('response.output_item.done', { output_index: 0, item })
      emit('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error()
    await writeFile(
      join(selectedHome, 'config.toml'),
      `model="gpt-5.4"
model_provider="mock"
[model_providers.mock]
name="Mock"
base_url="http://127.0.0.1:${addr.port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
[analytics]
enabled=false`,
    )
    const host = await openHost(data, '../../plugins', mac.publicKey, randomBytes(32), {
      binary: process.env.ARIA_TEST_CODEX_BIN!,
      home,
      codexHome,
    })
    const req = (url: string, body: object) =>
      host.request({ assistant: 'main', method: 'POST', url: 'agent/' + url, body }) as Promise<CodexSnapshot>
    try {
      host.runtime.acceptDevice(mac)
      const owner = { userId: 'owner', assistantId: 'main' }
      const status = () => host.runtime.devices.status(owner)
      const plugin = async (id: string, enabled: boolean) => {
        await host.runtime.plugins.change(owner, { id, enabled, revision: (await status()).revision })
        await vi.waitFor(async () => expect((await status()).device?.online).toBe(true))
      }
      await vi.waitFor(async () => expect((await status()).device?.online).toBe(true))
      await plugin('files', false)
      const { id } = await req('create', { workspace: 'scratch', profile })
      const change = {
        version: 0,
        revision: (await status()).revision,
        confirm: true,
        forConversation: true,
        directory: { rootId: root.id, path: '', identity },
      }
      const granted = await req('directory', { id, revision: 0, change: { ...change, enableFilePlugin: true } })
      expect(granted.fileScope?.state).toBe('selected')
      expect(await status()).toMatchObject({ filePluginDisabled: false, revision: change.revision + 1 })
      expect(mac.requests).toHaveLength(0)
      expect(requests).toHaveLength(0)
      const [item] = (await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal',
        body: { action: 'save', entry: { kind: 'preference', text: '周报仅列风险-637', pinned: true } },
      })) as import('@aria/contracts').PersonalItem[]
      const send = { id, messageId: randomUUID(), text: '读周报并补充，然后安排日程', revision: granted.revision }
      await expect(req('send', { ...send, personal: [{ id: item!.id, version: randomUUID() }] })).rejects.toThrow(
        'PERSONAL_CHANGED',
      )
      await req('send', { ...send, personal: [{ id: item!.id, version: item!.version }] })
      const wait = async (complete = false, session = id) => {
        let s = await req('poll', { id: session })
        while (['running', 'starting', 'stopping'].includes(s.status) && (complete || !s.waiting))
          s = (await req('poll', { id: session, revision: s.revision })) ?? s
        return s
      }
      const write = await wait()
      await expect(
        req('send', { id, revision: write.revision, messageId: randomUUID(), text: '重复发送' }),
      ).rejects.toThrow('STALE_REVISION')
      await expect(
        req('permission', {
          id,
          action: {
            actionId: randomUUID(),
            requestId: write.devicePermission?.requestId,
            revision: write.devicePermission?.revision,
            choice: 'once',
            writeDigest: '0'.repeat(64),
          },
        }),
      ).rejects.toThrow('INVALID_MESSAGE')
      expect(write.devicePermission?.writePreview).toEqual({
        mode: 'append',
        before: '私有正文-2739',
        after: '私有正文-2739补充',
      })
      expect(mac.requests.map((x) => x.type)).toEqual(['read'])
      const { requestId, revision, writeDigest } = write.devicePermission!
      await req('permission', {
        id,
        action: { actionId: randomUUID(), requestId, revision, choice: 'once', writeDigest },
      })
      const card = await wait()
      expect(card.calendar?.phase).toBe('prepared')
      expect(mac.requests.map((x) => x.mode ?? x.type)).toEqual(['read', 'write', 'probe'])
      expect(requests).toHaveLength(3)
      const action = {
        callId: card.calendar!.callId,
        revision: card.calendar!.revision,
        choice: 'confirm',
        actionId: randomUUID(),
      }
      await req('calendar', { id, action })
      const done = await wait(true)
      expect(done.status).toBe('completed')
      expect(done.entries.find((e) => e.kind === 'answer')?.personalRefs).toEqual([
        { id: item!.id, version: item!.version },
      ])
      expect(mac.requests.map((x) => x.mode ?? x.type)).toEqual(['read', 'write', 'probe', 'create'])
      expect(await host.request({ url: 'usage', method: 'GET', assistant: 'main' })).toMatchObject({
        files: 2,
        calendar: 1,
        turns: 1,
      })
      expect(requests).toHaveLength(4)
      expect(JSON.stringify(requests[0].input)).toContain('周报仅列风险-637')
      expect(JSON.stringify(write.entries)).not.toContain('周报仅列风险-637')
      expect(requests[0].tools.map((t: any) => t.name)).toEqual(
        expect.arrayContaining(['aria_files_read', 'aria_calendar_create', 'aria_extensions']),
      )
      expect(JSON.stringify(requests[1].input)).toContain('私有正文-2739')
      expect(JSON.stringify(requests[3].input)).toContain('created')
      expect(JSON.stringify(requests)).not.toContain('aria-check-791')
      expect(JSON.stringify(requests)).not.toContain(identity)
      expect(JSON.stringify(done.entries)).toContain('aria-check-791')
      expect(JSON.stringify(done.entries)).not.toContain('私有正文-2739')
      calls[4] = ['aria_calendar_create', { title: '复盘', start: '2099-03-02T12:00', duration: 30 }]
      calls[5] = ['aria_calendar_create', { title: '复盘', start: '2099-03-02T13:00', duration: 30 }]
      await req('send', { id, messageId: randomUUID(), text: '安排复盘', revision: done.revision })
      const old = await wait()
      expect(old.calendar?.phase).toBe('prepared')
      expect(old.canSteer).toBe(true)
      await req('steer', { id, runId: old.runId, messageId: randomUUID(), text: '推迟一小时' })
      const corrected = await wait()
      expect(corrected.calendar?.callId).not.toEqual(old.calendar?.callId)
      expect(corrected.calendar?.start).toBe(Date.parse('2099-03-02T13:00+08:00'))
      await expect(
        req('calendar', {
          id,
          action: { ...action, actionId: randomUUID(), callId: old.calendar!.callId, revision: old.calendar!.revision },
        }),
      ).rejects.toThrow('STALE_REVISION')
      await req('calendar', {
        id,
        action: {
          ...action,
          choice: 'cancel',
          actionId: randomUUID(),
          callId: corrected.calendar!.callId,
          revision: corrected.calendar!.revision,
        },
      })
      expect((await wait(true)).status).toBe('completed')
      expect(mac.requests.filter((m) => m.mode === 'create')).toHaveLength(1)
      expect(JSON.stringify(requests[5].input)).toContain('推迟一小时')
      const fork = await req('fork', { id, revision: (await req('poll', { id })).revision })
      const branch = await req('poll', { id: fork.id })
      expect(branch.fileScope).toBeUndefined()
      const fresh = await req('poll', { id })
      expect(fresh.fileScope?.state).toBe('selected')
      const lock = await req('configure', {
        id,
        revision: fresh.revision,
        settings: { model: '', effort: '', disabled: [], permissions: 'read-only' },
      })
      calls[7] = ['aria_files_write', { relativePath: 'blocked.txt', mode: 'create', content: 'test' }]
      calls[8] = ['aria_calendar_create', { title: '禁止写入', start: '2099-03-02T15:00', duration: 60 }]
      await req('send', { id, messageId: randomUUID(), text: '只读测试', revision: lock.revision })
      const readonly = await wait()
      expect(readonly.status).toBe('completed')
      for (const title of ['写入文件', '创建日程']) {
        expect(readonly.entries).toContainEqual(
          expect.objectContaining({
            kind: 'tool',
            title,
            status: 'blocked',
            text: expect.stringContaining('只读沙箱'),
          }),
        )
      }
      expect(mac.requests.filter((m) => m.type === 'write')).toHaveLength(1)
      expect(mac.requests.filter((m) => m.mode === 'probe')).toHaveLength(3)
      expect(requests).toHaveLength(10)
      const removed = await req('directory', {
        id,
        revision: readonly.revision,
        change: { confirm: true, revision: (await status()).revision, version: 1, directory: null },
      })
      expect(removed.fileScope?.state).toBe('disabled')
      calls[10] = ['aria_files_read', { relativePath: 'report.txt' }]
      await req('send', { id, messageId: randomUUID(), text: '未授权测试', revision: removed.revision })
      expect((await wait()).status).toBe('completed')
      expect(mac.requests.filter((m) => m.type === 'read')).toHaveLength(1)
      expect(JSON.stringify(requests[11].input)).toContain('DIRECTORY_REQUIRED')
      calls[12] = ['aria_calendar_free_busy', { start: '2099-03-02T18:00', duration: 30 }]
      await req('send', { id: fork.id, messageId: randomUUID(), text: '查询空档', revision: branch.revision })
      expect((await wait(true, fork.id)).status).toBe('completed')
      expect(requests[12].tools.map((t: any) => t.name)).toContain('aria_calendar_free_busy')
      expect(JSON.stringify(requests[13].input)).toContain('Asia/Shanghai')
      expect(mac.requests.filter((m) => m.mode === 'probe')).toHaveLength(4)
      calls[14] = ['aria_calendar_create', { title: '停止测试', start: '2099-03-02T18:00', duration: 30 }]
      await req('send', {
        id: fork.id,
        messageId: randomUUID(),
        text: '创建这条日程',
        revision: (await req('poll', { id: fork.id })).revision,
      })
      const pending = await wait(false, fork.id)
      expect(pending.calendar?.phase).toBe('prepared')
      await req('stop', { id: fork.id, runId: pending.runId })
      const halted = await wait(true, fork.id)
      expect(halted.status).toBe('interrupted')
      expect(halted.calendar).toBeUndefined()
      expect(halted.waiting).toBe(false)
      expect(mac.requests.filter((m) => m.mode === 'create')).toHaveLength(1)
      // Reproduce a selected directory with the assistant plugin or a dependent tool switched off.
      const missing = await req('poll', { id })
      expect(missing.entries).toContainEqual(
        expect.objectContaining({
          kind: 'tool',
          title: '读取文件',
          status: 'blocked',
          text: expect.stringContaining('授权目录'),
        }),
      )
      await req('directory', {
        id,
        revision: missing.revision,
        change: { ...change, version: 2, revision: (await status()).revision },
      })
      const dispatched = mac.requests.length
      for (const [setting, reason] of [
        ['files', '「文件检索」插件已停用'],
        ['files.read', '文件读取已关闭'],
        ['files.search', '文件搜索已关闭'],
      ] as const) {
        await plugin(setting, false)
        const current = await req('poll', { id })
        const start = current.entries.length
        const index = requests.length
        calls[index] = ['aria_files_list', {}]
        await req('send', { id, revision: current.revision, text: '描述一下这个项目', messageId: randomUUID() })
        const denied = await wait()
        expect(denied.status).toBe('completed')
        expect(denied.fileScope?.state).toBe('selected')
        const entries = denied.entries.slice(start).filter((e) => e.title === '浏览目录')
        expect(entries).toEqual([
          expect.objectContaining({ kind: 'tool', status: 'blocked', text: expect.stringContaining(reason) }),
        ])
        const output = JSON.stringify(
          requests[index + 1].input.filter(
            (x: any) => x.call_id === 'call_' + (index + 1) && x.type === 'function_call_output',
          ),
        )
        expect(output).toContain(reason)
        expect(output).toContain('PERMISSION_DENIED')
        expect(output).not.toContain(identity)
        expect(mac.requests).toHaveLength(dispatched)
        await plugin(setting, true)
      }
      expect(requests).toHaveLength(21)
      const state = (await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal/automatic',
        body: { enabled: true, version: null },
      })) as { policy: { version: string } }
      const a = await req('create', { profile, workspace: 'scratch' })
      const next = await req('create', { profile, workspace: 'scratch' })
      const selected = { automatic: state.policy.version, items: [] }
      await req('send', {
        id: a.id,
        revision: a.revision,
        messageId: randomUUID(),
        text: '我喜欢简短的回复。',
        personal: selected,
      })
      const first = await wait(true, a.id)
      expect(first.entries.at(-1)?.text).toEqual('处理完成')
      const library = async () =>
        (await host.request({
          assistant: 'main',
          method: 'GET',
          url: 'personal',
        })) as import('@aria/contracts').PersonalItem[]
      await vi.waitFor(async () => expect((await library()).some((i) => i.automatic)).toBe(true))
      const saved = (await library()).find((i) => i.automatic)!
      expect(saved).toMatchObject({
        text: '我喜欢简短的回复',
        pinned: true,
        source: { user: true, conversation: a.id },
      })
      await req('send', {
        id: next.id,
        revision: next.revision,
        messageId: randomUUID(),
        text: '给我一个示例',
        personal: { ...selected, items: [{ id: saved.id, version: saved.version }] },
      })
      expect((await wait(true, next.id)).status).toBe('completed')
      expect(requests).toHaveLength(23)
      expect(JSON.stringify(requests[22].input)).toContain(saved.text)
      expect(JSON.stringify(requests[22].input)).not.toContain('<!--aria-')
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal',
        body: { action: 'delete', id: saved.id, version: saved.version },
      })
      const afterUndo = await req('create', { profile, workspace: 'scratch' })
      const third = {
        id: afterUndo.id,
        revision: afterUndo.revision,
        messageId: randomUUID(),
        text: '给我一个新的示例',
      }
      await expect(
        req('send', { ...third, personal: { ...selected, items: [{ id: saved.id, version: saved.version }] } }),
      ).rejects.toThrow('PERSONAL_CHANGED')
      await req('send', { ...third, personal: selected })
      expect((await wait(true, afterUndo.id)).status).toBe('completed')
      expect(requests).toHaveLength(24)
      expect(JSON.stringify(requests[23].input)).not.toContain(saved.text)
      const cfg = join(selectedHome, 'config.toml')
      await writeFile(cfg, (await readFile(cfg, 'utf8')).replace('/v1"', '/another/v1"'))
      await req('resources', { id })
      const before = await req('poll', { id })
      await req('send', { id, revision: before.revision, messageId: randomUUID(), text: '接收方变化' })
      const switched = await wait()
      expect(switched.status).toBe('failed')
      expect(switched.entries.at(-1)?.text).toContain('模型服务')
      expect(requests).toHaveLength(24)
      expect(await host.runtime.queries.list({ userId: 'owner', assistantId: 'main' })).toEqual([])
    } finally {
      await host.close()
      server.closeAllConnections()
      server.close()
      await rm(home, { recursive: true, force: true, maxRetries: 4 })
    }
  },
  30000,
)

test('待办只在确认后创建一次日历提醒，重复提交复用回执，不调用模型', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-todo-'))
  const mac = new Mac()
  const host = await openHost(dir, '../../plugins', mac.publicKey, randomBytes(32))
  try {
    host.runtime.acceptDevice(mac)
    await vi.waitFor(async () =>
      expect((await host.runtime.devices.status({ userId: 'owner', assistantId: 'main' })).device?.online).toBe(true),
    )
    const [item] = (await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'personal',
      body: { action: 'save', entry: { kind: 'todo', text: '整理材料', pinned: false } },
    })) as import('@aria/contracts').PersonalItem[]
    const req = (op: string, input: object = {}) =>
      host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal/todo',
        body: { op, id: item!.id, version: item!.version, ...input },
      }) as Promise<{
        write: import('@aria/contracts').WriteCard | null
        detail: import('@aria/contracts').ToolCallDetail | null
      }>
    const plan = () => req('plan', { start: '2099-06-01T12:00', duration: 30, reminder: 10 })
    await plan()
    await host.runtime.idle()
    const first = (await req('status')).write!
    await req('act', {
      action: { actionId: randomUUID(), choice: 'cancel', callId: first.callId, revision: first.revision },
    })
    expect((await req('status')).detail?.status).toBe('cancelled')
    await plan()
    await host.runtime.idle()
    const { write } = await req('status')
    expect(write?.callId).not.toBe(first.callId)
    expect(write).toMatchObject({ title: '整理材料', phase: 'prepared', reminder: 10 })
    expect(mac.requests.map((m) => m.mode)).toEqual(['probe', 'probe'])
    expect(mac.requests[0].params).not.toHaveProperty('reminder')
    await plan()
    await expect(
      host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal',
        body: { action: 'delete', id: item!.id, version: item!.version },
      }),
    ).rejects.toThrow('WRITE_PENDING')
    const action = { actionId: randomUUID(), choice: 'confirm', callId: write!.callId, revision: write!.revision }
    await req('act', { action })
    await host.runtime.idle()
    await req('act', { action })
    expect((await plan()).detail?.status).toBe('succeeded')
    expect(mac.requests.map((m) => m.mode)).toEqual(['probe', 'probe', 'create'])
    expect(mac.requests[2].params).toMatchObject({ title: '整理材料', reminder: 10 })
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'personal',
      body: { action: 'delete', id: item!.id, version: item!.version },
    })
    await expect(plan()).rejects.toThrow('PERSONAL_CHANGED')
    expect((await host.runtime.codexTools('main', item!.id, 'todo').status()).call).toBeNull()
    expect(await host.request({ assistant: 'main', method: 'GET', url: 'usage' })).toMatchObject({
      calendar: 2,
      memories: 0,
      turns: 0,
    })
    expect(await host.runtime.queries.list({ userId: 'owner', assistantId: 'main' })).toEqual([])
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test.skipIf(!process.env.ARIA_TEST_CODEX_BIN)(
  '首轮网关失败后切回本机，目录随会话保留，重启不重发，手动重试使用新线程',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-retry-')))
    const codexHome = join(home, 'codex')
    await mkdir(codexHome)
    await mkdir(join(home, 'data'))
    const mac = new Mac()
    const sent: { path: string; body: string }[] = []
    const server = createServer(async (req, res) => {
      if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
      let body = ''
      for await (const part of req) body += part
      sent.push({ path: req.url, body })
      if (req.url.startsWith('/gateway/')) return res.writeHead(503).end('sensitive-upstream')
      const item = {
        type: 'message',
        id: 'msg_ok',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '已完成', annotations: [] }],
      }
      const response = { id: 'resp_ok', status: 'completed', output: [item] }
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
    await writeFile(
      join(codexHome, 'config.toml'),
      [
        'model="gpt-5.4"',
        'model_provider="mock"',
        '[model_providers.mock]',
        'name="Mock"',
        'base_url="' + origin + '/native"',
        'wire_api="responses"',
        'request_max_retries=0',
        'stream_max_retries=0',
      ].join('\n'),
    )
    const key = randomBytes(32)
    const open = () =>
      openHost(join(home, 'data'), '../../plugins', mac.publicKey, key, {
        binary: process.env.ARIA_TEST_CODEX_BIN!,
        home,
        codexHome,
      })
    let host = await open()
    const req = <T = CodexSnapshot>(url: string, body: object) =>
      host.request({ assistant: 'main', url, body, method: 'POST' }) as Promise<T>
    try {
      host.runtime.acceptDevice(mac)
      const status = () => host.runtime.devices.status({ userId: 'owner', assistantId: 'main' })
      await vi.waitFor(async () => expect((await status()).device?.online).toBe(true))
      await req('drafts/import', {
        profile: {
          name: '网关',
          format: 'openai-responses',
          model: 'gpt-5.4',
          baseUrl: origin + '/gateway',
          contextWindow: 64000,
          maxOutputTokens: 4096,
          apiKey: 'private-fixture',
        },
      })
      const { id } = await req('agent/create', { workspace: 'scratch' })
      const gateway = (await req<import('@aria/contracts').CodexModels>('agent/models', { id })).gateways![0]!
      const settings = { model: gateway.model, effort: '', disabled: [] }
      const configured = await req('agent/configure', { id, revision: 0, settings: { ...settings, gateway } })
      const granted = await req('agent/directory', {
        id,
        revision: configured.revision,
        change: {
          version: 0,
          revision: (await status()).revision,
          confirm: true,
          forConversation: true,
          enableFilePlugin: true,
          directory: { rootId: root.id, path: '', identity },
        },
      })
      const send = async (revision: number, text: string) => {
        let s = await req('agent/send', { id, revision, messageId: randomUUID(), text, gatewayOrigin: origin })
        while (s.status === 'running' || s.status === 'starting')
          s = (await req('agent/poll', { id, revision: s.revision })) ?? s
        return s
      }
      const failed = await send(granted.revision, '第一次输入')
      expect(failed.status).toBe('failed')
      expect(failed.entries.at(-1)?.text).toContain('HTTP 503')
      expect(JSON.stringify(failed)).not.toMatch(/private-fixture|sensitive-upstream/)
      expect(failed.canRecover).toBe(true)
      const recover = {
        id,
        profile: 'local',
        revision: failed.revision,
        settings: { ...settings, model: '' },
        confirm: true,
      }
      await expect(req('agent/recover', { ...recover, confirm: false })).rejects.toThrow()
      await expect(req('agent/recover', { ...recover, revision: 0 })).rejects.toThrow('STALE_REVISION')
      const original = host.runtime.codexTools('main', id, 'local:' + gateway.id)
      const target = host.runtime.codexTools('main', id, 'local:native')
      await expect(
        original.moveDirectory('local:native', granted.fileScope!, async () => {
          throw Error('SAVE_FAILED')
        }),
      ).rejects.toThrow('SAVE_FAILED')
      expect(await original.fileScope()).toEqual(granted.fileScope)
      expect(await target.fileScope()).toBeUndefined()
      await expect(
        req('agent/recover', { ...recover, settings: { ...settings, gateway: { ...gateway, id: 'changed' } } }),
      ).rejects.toThrow('CODEX_GATEWAY_CHANGED')
      await expect(req('agent/recover', { ...recover, settings: { ...settings, model: 'missing' } })).rejects.toThrow(
        'CODEX_SETTINGS',
      )
      const ready = await req('agent/recover', recover)
      expect(ready.settings?.gateway).toBeUndefined()
      expect(ready.canResume).toBe(false)
      expect(ready.fileScope?.directories).toEqual(granted.fileScope?.directories)
      expect(ready.entries.find((e) => e.kind === 'user')?.text).toBe('第一次输入')
      expect(await host.runtime.codexTools('main', id, 'local:' + gateway.id).fileScope()).toBeUndefined()
      expect(sent.map((s) => s.path)).toEqual(['/gateway/responses'])
      await host.close()
      host = await open()
      const restored = await req('agent/poll', { id })
      expect(restored.fileScope?.directories).toEqual(granted.fileScope?.directories)
      expect(restored.settings?.gateway).toBeUndefined()
      expect(sent).toHaveLength(1)
      const result = await send(restored.revision, '新的输入')
      expect(result.status, JSON.stringify(result.entries)).toBe('completed')
      expect(sent.map((s) => s.path)).toEqual(['/gateway/responses', '/native/responses'])
      expect(sent[1]!.body).toContain('新的输入')
      expect(sent[1]!.body).not.toContain('第一次输入')
      await expect(
        req('agent/recover', { ...recover, revision: result.revision, settings: { ...settings, gateway } }),
      ).rejects.toThrow()
    } finally {
      await host.close()
      server.closeAllConnections()
      server.close()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  45000,
)
