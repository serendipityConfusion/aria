import { parseCodex } from '@aria/assistant-core/distribution/codex'
import { checkPackage } from '@aria/assistant-core/distribution/sdk'
import { runCodexJS } from '@aria/assistant-core/platform/script'
import { randomBytes, createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { anthropicProvider, demoProvider, openAIProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'
import { createHttpApp } from './http.js'

let skill: ReturnType<typeof parseCodex>['plugin'] | undefined
let db: Awaited<ReturnType<typeof testDatabase>>
let hold = false
let pending: Record<string, unknown> | null = null
const life = { ...owner, assistantId: 'life' }
let r: Runtime
let app: Awaited<ReturnType<typeof createHttpApp>>['app']
let url: string
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
const root = { id: 'a'.repeat(32), alias: '周报' }
let socket: WebSocket
let scoped = false
let direct = false
let corruptReceipt = false
let writable = false
let metadata = false
let multi = false
const secondRoot = { id: 'b'.repeat(32), alias: '其它资料' }
const identity = 'c'.repeat(64)
let reads = 0
let files: { path: string; modified: number; size?: number; line?: number }[] = []
let truncated = false
const defaultText = '进展：已交付\n风险：延期'
let fileText = defaultText
const frames: Record<string, unknown>[] = []
async function connect(code?: string, ack = true, folder: typeof root | null = root, search = true) {
  const ws = (socket = new WebSocket(url))
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString())
    frames.push(m)
    const reply = (obj: object) => ws.send(JSON.stringify(obj))
    if (m.type === 'challenge')
      reply({
        type: 'hello',
        name: '个人 Mac',
        code,
        publicKey,
        signature: sign(null, Buffer.from('aria-v1|' + m.nonce), keys.privateKey).toString('hex'),
        root: folder,
        ...(writable ? { fileWriteVersion: '1.0.0' } : {}),
        ...(metadata ? { fileMetadataVersion: '1.0.0' } : {}),
        ...(multi ? { multipleDirectoryVersion: '1.0.0' } : {}),
        ...(direct ? { conversationDirectoryVersion: '1.0.0' } : {}),
        ...(scoped ? { directoryVersion: '1.0.0', additional: [secondRoot] } : {}),
        tool: 'reports.read',
        ...(search ? { searchVersion: '1.0.0', filesVersion: '1.0.0', fileCountVersion: '1.0.0' } : {}),
        version: '1.0.0',
      })
    if (m.type === 'policy' && ack) reply({ type: 'synced', syncId: m.syncId, revision: m.revision })
    if (m.type === 'policy' && ack && pending) reply({ type: 'pendingReceipt', ...pending })
    if (m.type === 'resume' && pending) reply({ type: 'result', ...pending, code: 'OK', text: '进展：补收成功' })
    if (m.type === 'directories')
      reply({
        type: 'directories',
        requestId: m.requestId,
        deviceId: m.deviceId,
        revision: m.revision,
        code: 'OK',
        page: { names: ['进度'], identity, more: false },
      })
    if (m.type === 'write') {
      if (hold) {
        reply({ type: 'accepted', callId: m.callId, attempt: m.attempt, revision: m.revision, deviceId: m.deviceId })
        return
      }
      reply({
        type: 'result',
        callId: m.callId,
        attempt: m.attempt,
        revision: m.revision,
        deviceId: m.deviceId,
        code: 'OK',
        bytes: Buffer.byteLength(m.write.text),
        digest: corruptReceipt ? '0'.repeat(64) : createHash('sha256').update(m.write.text).digest('hex'),
      })
    }
    if (m.type === 'read') {
      const ref = { callId: m.callId, attempt: m.attempt, revision: m.revision, deviceId: m.deviceId }
      reply({ type: 'accepted', ...ref })
      if (m.tool === 'files.search' && m.filter.mode === 'list') {
        reply({
          type: 'result',
          ...ref,
          code: 'OK',
          files: m.additional ? [] : [{ path: 'index.ts', kind: 'file', size: 26, modified: 5 }],
          truncated: false,
        })
        return
      }
      if (m.tool === 'files.search' && m.filter.mode === 'count') {
        reply({ type: 'result', ...ref, code: 'OK', files: [], truncated, count: 5142 })
        return
      }
      if (m.tool === 'files.search') {
        reply({ type: 'result', ...ref, code: 'OK', files: files.map((f) => ({ size: 40, ...f })), truncated })
        return
      }
      if (m.tool === 'reports.search') {
        reply({ type: 'result', ...ref, code: 'OK', files, truncated })
        return
      }
      reads++
      if (m.relativePath === '缺失.md') {
        reply({ type: 'result', ...ref, code: 'FILE_NOT_FOUND' })
        return
      }
      if (hold) {
        if (m.tool === 'files.read' && m.relativePath === 'partial.txt')
          reply({ type: 'fileChunk', ...ref, code: 'OK', offset: 0, text: '旧片段' })
        pending = ref
        return
      }
      if (m.tool === 'files.read' && Buffer.byteLength(fileText) > 65536) {
        const first = fileText.slice(0, 16000)
        reply({ type: 'fileChunk', ...ref, code: 'OK', offset: 0, text: first })
        reply({
          type: 'result',
          ...ref,
          code: 'OK',
          offset: Buffer.byteLength(first) + (corruptReceipt ? 1 : 0),
          text: fileText.slice(first.length),
        })
        return
      }
      reply({ type: 'result', ...ref, code: 'OK', text: fileText })
    }
  })
  await once(ws, 'open')
}
const state = () => r.devices.status(owner)
async function ask(text: string, who = owner as { userId: string; assistantId: string }) {
  const scope = { ...who, conversationId: await r.commands.create(who) }
  await r.commands.submit(scope, randomUUID(), text)
  await r.idle()
  return scope
}
beforeEach(async () => {
  skill = undefined
  db = await testDatabase()
  frames.length = 0
  reads = 0
  scoped = false
  direct = false
  corruptReceipt = writable = multi = metadata = false
  files = []
  truncated = false
  fileText = defaultText
  hold = false
  pending = null
  r = await createRuntime(db, demoProvider, '../../plugins', ['clock', 'reports', 'files', 'weather', 'plugin'], {
    installedSkills: () => (skill ? [skill] : []),
    runPluginTool: runCodexJS,
    receiptKey: randomBytes(32),
    bindings: ['clock.now', 'reports.read', 'reports.search', 'files.search', 'files.read', 'weather.query'],
    weatherTransport: async () => {
      throw Error('EGRESS')
    },
  })
  ;({ app } = await createHttpApp({ db, runtime: r, origin: 'http://localhost:3210' }))
  await app.listen(0, '127.0.0.1')
  url = (await app.getUrl()).replace('http:', 'ws:') + '/api/device'
  await r.start()
})
afterEach(async () => {
  vi.restoreAllMocks()
  socket?.terminate()
  await r?.stop()
  await app?.close()
  await db.close()
})
test('未绑定时不派发，配对核对后还须显式绑定，重连必须先应答新策略', async () => {
  expect((await state()).enabled).toBe(false)
  const blocked = await ask('总结周报 50.md')
  expect((await r.audit.search(blocked)).at(-1)?.event).toBe('tool.denied')
  await pairReady()
  const s = await ask('总结周报 50.md')
  const snap = await r.queries.snapshot(s)
  expect(snap.messages.at(-1)?.content).toContain('已交付')
  expect(reads).toBe(1)
  expect(snap.events.some((e) => e.type === 'permission.requested')).toBe(false)
  expect(JSON.stringify(snap.events)).not.toContain('已交付')
  expect(
    await r.queries.toolCall(s, String(snap.events.find((e) => e.type === 'tool.call')!.data.callId)),
  ).toMatchObject({ target: 'device', params: { relativePath: '50.md' }, status: 'succeeded' })
  expect(JSON.stringify(await r.audit.search(s))).not.toContain('50.md')
  expect(
    (
      await db
        .sql()
        .query('SELECT result FROM task_reads WHERE conversation_id=$1 AND code=$2', [s.conversationId, 'OK'])
    ).rows,
  ).toEqual([{ result: { bytes: Buffer.byteLength('进展：已交付\n风险：延期') } }])
  await expect(r.queries.snapshot({ ...s, ...life })).rejects.toThrow('NOT_FOUND')
  await ask('总结周报 ../private.md')
  expect(reads).toBe(1)
  socket.terminate()
  const count = frames.filter((f) => f.type === 'policy').length
  await connect(undefined, false)
  await expect.poll(() => frames.filter((f) => f.type === 'policy').length).toBe(count + 1)
  await expect.poll(async () => (await state()).device?.online).toBe(false)
  const offline = await ask('总结周报 51.md')
  expect((await r.queries.snapshot(offline)).task?.status).toBe('waiting_device')
  expect(reads).toBe(1)
  socket.terminate()
  await connect()
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect(reads).toBe(1)
  await r.commands.submit(offline, 'retry', '/retry')
  await r.idle()
  expect(reads).toBe(2)
  expect((await r.queries.snapshot(offline)).events.filter((e) => e.type === 'tool.call')).toHaveLength(1)
  expect((await r.log.search(offline)).map((e) => e.action)).toEqual(['intent', 'call', 'finish'])
})
test('审批恢复冻结的调用，助手隔离，拒绝或切换开关后不能重放', async () => {
  await pairReady()
  const change = async (enabled: boolean) =>
    r.devices.change(owner, { kind: 'permissions', enabled, revision: (await state()).revision })
  await change(true)
  const rev = (await state()).revision
  await change(true)
  expect((await state()).revision).toBe(rev)
  const s = await ask('总结周报 50.md')
  const task = (await r.queries.snapshot(s)).task!
  expect(task.status).toBe('waiting_permission')
  expect(reads).toBe(0)
  const decision = {
    requestId: task.permission!.requestId,
    actionId: randomUUID(),
    revision: task.permission!.revision,
    choice: 'always' as const,
  }
  await r.commands.decide(s, decision)
  await r.commands.decide(s, decision)
  await r.idle()
  expect(reads).toBe(1)
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  await ask('总结周报 50.md')
  expect(reads).toBe(2)
  const second = await ask('总结周报 50.md', life)
  const card = (await r.queries.snapshot(second)).task!.permission!
  expect(card.relativePath).toBe('50.md')
  await r.commands.decide(second, {
    ...decision,
    actionId: randomUUID(),
    requestId: card.requestId,
    revision: card.revision,
    choice: 'deny',
  })
  expect((await r.queries.snapshot(second)).task?.status).toBe('waiting_input')
  const other = await ask('总结周报 51.md')
  const stale = (await r.queries.snapshot(other)).task!.permission!
  await change(false)
  await expect(
    r.commands.decide(other, {
      ...decision,
      actionId: randomUUID(),
      requestId: stale.requestId,
      revision: stale.revision,
    }),
  ).rejects.toThrow('PERMISSIONS_DISABLED')
  expect((await r.queries.snapshot(other)).task?.status).toBe('waiting_input')
  expect(reads).toBe(2)
  await change(true)
  expect((await state()).grants).toHaveLength(0)
})

test('插件示例只派发指定文件，回放能区分派发、电脑接收和结果', async () => {
  await pairReady()
  const s = await ask('总结周报目录里的第 50 周.md')
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([{ rootId: root.id, relativePath: '第 50 周.md' }])
  const { events } = await r.queries.snapshot(s)
  const steps = events.filter((e) => ['tool.attempt', 'device.accepted', 'tool.result'].includes(e.type))
  expect(steps.map((e) => e.type)).toEqual(['tool.attempt', 'device.accepted', 'tool.result'])
  expect(steps[1]!.data).toEqual({ callId: steps[0]!.data.callId, attempt: 1 })
  await ask('总结周报目录里的第 50 周.md 和第 51 周.md')
  expect(reads).toBe(1)
})

test('找不到文件时不自动重试，用户在原任务更正文件名后仅读取新路径', async () => {
  await pairReady()
  const s = await ask('总结周报 缺失.md')
  const before = await r.queries.snapshot(s)
  expect(before.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
  expect(before.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('FILE_NOT_FOUND')
  expect(reads).toBe(1)
  await r.commands.submit(s, randomUUID(), '2026/实际文件名.md')
  await r.idle()
  const after = await r.queries.snapshot(s)
  expect(after.task).toMatchObject({ taskId: before.task!.taskId, status: 'completed' })
  expect(frames.filter((f) => f.type === 'read').map((f) => f.relativePath)).toEqual(['缺失.md', '2026/实际文件名.md'])
})
test('目录检查说明缺少的步骤，确认绑定后重试原消息只读一次', async () => {
  const s = await ask('总结周报 50.md')
  async function check(reason: string) {
    const snap = await r.queries.snapshot(s)
    const denied = snap.events.findLast((e) => e.type === 'tool.denied')!
    expect(denied.data).toMatchObject({ reason, code: 'PERMISSION_DENIED', attempt: 0 })
    expect((await r.audit.search(s)).at(-1)).toMatchObject({ code: reason, callId: denied.data.callId })
    expect(JSON.stringify(denied.data)).not.toContain('50.md')
    expect(snap.task?.retryAvailable).toBe(true)
    expect(reads).toBe(0)
  }
  async function retry() {
    await r.commands.submit(s, randomUUID(), '/retry')
    await r.idle()
  }
  await check('DEVICE_NOT_PAIRED')
  await pair(false)
  await retry()
  await check('ROOT_NOT_SELECTED')
  socket.terminate()
  await connect()
  await expect.poll(async () => (await state()).device?.root?.id).toBe(root.id)
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  await retry()
  await check('ROOT_NOT_BOUND')
  await bind()
  await retry()
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  expect(reads).toBe(1)
})
async function pair(withRoot: boolean) {
  const { code } = await r.devices.issue(owner)
  expect(code).toMatch(/^\d{8}$/)
  await connect(code, true, withRoot ? root : null)
  await expect.poll(async () => (await state()).pending?.name).toBe('个人 Mac')
  const pending = (await state()).pending!
  expect((await state()).device).toBeNull()
  await r.devices.change(owner, { kind: 'confirm', fingerprint: pending.fingerprint })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect((await state()).bound).toBe(false)
}
async function bind() {
  await r.devices.change(owner, { kind: 'bind', rootId: root.id, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
}
async function pairReady() {
  await pair(true)
  await bind()
}
test('丢失回执后重连只核对原调用，已读电脑数据不会经天气工具外发或在解绑后回到模型', async () => {
  await pairReady()
  hold = true
  const work = ask('总结周报 50.md')
  await expect.poll(() => pending).not.toBeNull()
  socket.terminate()
  await connect()
  const s = await work
  expect((await r.queries.snapshot(s)).messages.at(-1)?.content).toContain('补收成功')
  expect(frames.filter((f) => f.type === 'resume')).toHaveLength(1)
  expect(reads).toBe(1)
  await r.commands.submit(s, 'weather', '北京天气怎么样')
  await r.idle()
  expect((await r.audit.search(s)).at(-1)).toMatchObject({ event: 'tool.denied', toolId: 'weather.query' })
  const requests = await r.log.search(s)
  await r.devices.change(owner, { kind: 'unbind', rootId: root.id, revision: (await state()).revision })
  await r.commands.submit(s, 'later', '这个周报有什么风险')
  await r.idle()
  expect(await r.log.search(s)).toEqual(requests)
  expect((await r.queries.snapshot(s)).events.some((e) => e.data.reason === 'ACCESS_DENIED')).toBe(true)
})
test('收到部分文件后重连，复用原调用并丢弃未完成的片段', async () => {
  await pairReady()
  hold = true
  const work = ask('读取文件 partial.txt')
  await expect.poll(() => pending).not.toBeNull()
  socket.terminate()
  await connect()
  const snapshot = await r.queries.snapshot(await work)
  expect(snapshot.messages.at(-1)?.content).toContain('补收成功')
  expect(JSON.stringify(snapshot)).not.toContain('旧片段')
  expect(reads).toBe(1)
})

test('文件分段字节偏移不连续时拒绝交给模型', async () => {
  await pairReady()
  corruptReceipt = true
  fileText = '中'.repeat(30000)
  const snapshot = await r.queries.snapshot(await ask('读取文件 app.txt'))
  expect(snapshot.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('INVALID_OUTPUT')
  expect(JSON.stringify(snapshot)).not.toContain('中'.repeat(20))
})

test('设备已接收后撤销配对，待处理结果不交给模型，旧密钥重连无法恢复绑定', async () => {
  await pairReady()
  hold = true
  const work = ask('总结周报 50.md')
  await expect.poll(() => pending).not.toBeNull()
  const saved = await state()
  await r.devices.change(owner, { kind: 'revoke', revision: saved.revision, deviceId: saved.device!.id })
  const s = await work
  expect((await r.audit.search(s)).at(-1)?.code).toBe('PERMISSION_DENIED')
  expect((await state()).device).toBeNull()
  await connect()
  await expect.poll(() => frames.at(-1)?.type).toBe('unpaired')
  expect((await state()).bound).toBe(false)
  expect((await r.log.search(s)).some((e) => e.resultRefs.length)).toBe(false)
})
test('五次错误使配对码失效，配对码、公钥不进入审计日志', async () => {
  const { code } = await r.devices.issue(owner)
  for (let i = 0; i < 6; i++) {
    await connect(i === 5 ? code : code === '00000000' ? '00000001' : '00000000')
    await once(socket, 'close')
  }
  const current = await state()
  expect(current.pending).toBeNull()
  expect(current.history.filter((h) => h.event === 'device.rejected')).toHaveLength(5)
  expect(JSON.stringify(current.history)).not.toContain(code)
  expect(JSON.stringify(current.history)).not.toContain(publicKey)
})
test('离线批准后继续同一单次授权，重试不重复申请', async () => {
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  const s = await ask('总结周报 2026/第 50 周.md')
  const { requestId, revision } = (await r.queries.snapshot(s)).task!.permission!
  socket.terminate()
  await expect.poll(async () => (await state()).device?.online).toBe(false)
  await r.commands.decide(s, { requestId, revision, actionId: randomUUID(), choice: 'once' })
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.status).toBe('waiting_device')
  await connect()
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect(reads).toBe(0)
  await r.commands.submit(s, 'resume', '/retry')
  await r.idle()
  const result = await r.queries.snapshot(s)
  expect(result.task?.status).toBe('completed')
  expect(result.events.filter((e) => e.type === 'permission.requested')).toHaveLength(1)
  expect(result.events.filter((e) => e.type === 'tool.call')).toHaveLength(1)
  expect(reads).toBe(1)
  expect((await state()).grants).toHaveLength(0)
})
test('未给文件名时自动检索并读取唯一匹配，列表不进入模型、日志和时间线', async () => {
  await pairReady()
  files = [{ path: '2026/工作记录.md', modified: 100 }]
  const s = await ask('帮我总结第50周的周报')
  const snap = await r.queries.snapshot(s)
  expect(snap.task?.status).toBe('completed')
  expect(snap.messages.at(-1)?.content).toContain('已交付')
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([
    { tool: 'reports.search', filter: { week: 50, year: 0, keyword: '' } },
    { tool: 'reports.read', relativePath: files[0]!.path },
  ])
  const log = await r.log.search(s)
  expect(log.flatMap((x) => x.resultRefs)).toHaveLength(1)
  expect(JSON.stringify([snap.events, log, await r.audit.search(s)])).not.toContain('工作记录.md')
  const read = snap.events.find((e) => e.type === 'tool.call' && e.data.toolId === 'reports.read')!
  expect(snap.fileReceipts).toEqual([{ callId: read.data.callId, name: '工作记录.md', bytes: expect.any(Number) }])
  expect((await r.audit.search(s)).filter((x) => x.event === 'tool.succeeded').map((x) => x.toolId)).toEqual([
    'reports.search',
    'reports.read',
  ])
})
test('多份候选可刷新点选，过期或越界选择拒绝，最新周报按修改时间选择', async () => {
  await pairReady()
  files = [
    { path: '甲周报.md', modified: 200 },
    { path: '乙周报.md', modified: 300 },
  ]
  const s = await ask('列出周报目录里的文件')
  const snap = await r.queries.snapshot(s)
  expect(snap.task?.status).toBe('waiting_input')
  const choices = snap.task!.fileChoices!
  expect(choices.files.map((f) => f.path)).toEqual(['乙周报.md', '甲周报.md'])
  expect(reads).toBe(0)
  await expect(r.commands.submit(s, 'bad', '/choose ' + choices.callId + ' 9')).rejects.toThrow('STALE_REVISION')
  await r.commands.submit(s, 'pick', '/choose ' + choices.callId + ' 1')
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  await expect(r.commands.submit(s, 'again', '/choose ' + choices.callId + ' 1')).rejects.toThrow('STALE_REVISION')
  await ask('总结最新的周报')
  expect(frames.filter((f) => f.tool === 'reports.read').map((f) => f.relativePath)).toEqual(['甲周报.md', '乙周报.md'])
})
test('检索与正文分别审批，目录撤销使候选失效，空目录和截断禁止自动读取', async () => {
  await pairReady()
  const empty = await ask('总结周报')
  expect((await r.queries.snapshot(empty)).task?.fileChoices?.files).toEqual([])
  files = [{ path: '项目周报.md', modified: 200 }]
  truncated = true
  const partial = await ask('总结最新周报')
  const choices = (await r.queries.snapshot(partial)).task!.fileChoices!
  expect(choices.truncated).toBe(true)
  truncated = false
  await r.devices.change(owner, { kind: 'permissions', revision: (await state()).revision, enabled: true })
  expect((await r.queries.snapshot(partial)).task?.fileChoices).toBeUndefined()
  expect((await r.queries.snapshot(partial)).events.at(-1)?.data.reason).toBe('SEARCH_EXPIRED')
  await expect(r.commands.submit(partial, 'old', '/choose ' + choices.callId + ' 0')).rejects.toThrow('STALE_REVISION')
  const s = await ask('总结周报')
  async function approve(id: string) {
    const card = (await r.queries.snapshot(s)).task!.permission!
    expect(card.toolId).toBe(id)
    await r.commands.decide(s, {
      actionId: randomUUID(),
      requestId: card.requestId,
      revision: card.revision,
      choice: 'once',
    })
    await r.idle()
  }
  await approve('reports.search')
  expect(reads).toBe(0)
  await approve('reports.read')
  expect(reads).toBe(1)
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
})
test('只列出文件不走模型或其他技能，重试只展示新候选，停止后不再保留候选密文', async () => {
  await pairReady()
  files = [{ path: '第一次.csv', modified: 300, size: 40 }]
  const s = await ask('只列出包含伦敦现在几点的文件')
  const first = (await r.queries.snapshot(s)).task?.fileChoices
  expect(first?.files).toEqual(files)
  expect(await r.log.search(s)).toHaveLength(0)
  expect(frames.find((f) => f.type === 'read')).toMatchObject({
    tool: 'files.search',
    filter: { keyword: '伦敦现在几点' },
  })
  files = [{ path: '第二次.csv', modified: 400, size: 40 }]
  await r.commands.submit(s, randomUUID(), '/retry')
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.fileChoices?.files).toEqual(files)
  await expect(r.commands.submit(s, randomUUID(), '/choose ' + first!.callId + ' 0')).rejects.toThrow('STALE_REVISION')
  await r.commands.submit(s, randomUUID(), '/stop')
  expect((await r.queries.snapshot(s)).task?.fileChoices).toBeUndefined()
  expect(
    (
      await db
        .sql()
        .query("SELECT result FROM task_reads WHERE conversation_id=$1 AND result ? 'sealed'", [s.conversationId])
    ).rows,
  ).toEqual([])
  expect(reads).toBe(0)
})
test('旧版桌面端可按路径读取，检索需要更新且不派发', async () => {
  await pairReady()
  socket.terminate()
  await expect.poll(async () => (await state()).device?.online).toBe(false)
  await connect(undefined, true, root, false)
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect((await state()).searchSupported).toBe(false)
  expect(frames.findLast((f) => f.type === 'policy')).not.toHaveProperty('search')
  const s = await ask('总结周报')
  expect((await r.queries.snapshot(s)).events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe(
    'DEVICE_UPDATE_REQUIRED',
  )
  expect(frames.filter((f) => f.type === 'read')).toHaveLength(0)
  await ask('总结周报 50.md')
  expect(reads).toBe(1)
})
test('检索回执中的非法路径和重复候选被拒绝，不触发读取', async () => {
  await pairReady()
  for (const names of [['../文件.md'], ['.私人/记录.md'], ['甲.md', '甲.md']]) {
    files = names.map((path) => ({ path, modified: 1 }))
    const s = await ask('总结周报')
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.fileChoices).toBeUndefined()
    expect(snap.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('INVALID_OUTPUT')
  }
  expect(reads).toBe(0)
})
test('只绑定 reports.read 时不能扫描目录，拒绝检索前不发送用户关键词', async () => {
  await r.stop()
  await app.close()
  r = await createRuntime(db, demoProvider, '../../plugins', ['reports'], { bindings: ['reports.read'] })
  ;({ app } = await createHttpApp({ db, runtime: r, origin: 'http://localhost:3210' }))
  await app.listen(0, '127.0.0.1')
  url = (await app.getUrl()).replace('http:', 'ws:') + '/api/device'
  await r.start()
  await pairReady()
  expect((await state()).searchEnabled).toBe(false)
  const s = await ask('查找包含仅供检索的周报')
  const snap = await r.queries.snapshot(s)
  expect(snap.events.findLast((e) => e.type === 'tool.denied')?.data).toMatchObject({
    toolId: 'reports.search',
    reason: 'SEARCH_UNBOUND',
  })
  expect(frames.filter((f) => f.type === 'read')).toEqual([])
  expect(JSON.stringify([snap.events, await r.audit.search(s), frames])).not.toContain('仅供检索')
  await ask('总结周报 50.md')
  expect(reads).toBe(1)
})

test('通用文件检索独立授权，按首个命中行展示，读取不使用周报提示词或历史路径', async () => {
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  files = [{ path: 'src/订单.ts', line: 12, size: 180, modified: 400 }]
  const s = await ask('搜索包含「退款」的 ts 文件')
  async function approve(id: string, resource: string) {
    const card = (await r.queries.snapshot(s)).task!.permission!
    expect(card.toolId).toBe(id)
    expect(card.resource).toContain(resource)
    await r.commands.decide(s, {
      requestId: card.requestId,
      revision: card.revision,
      actionId: randomUUID(),
      choice: 'once',
    })
    await r.idle()
  }
  await approve('files.search', '退款')
  const snap = await r.queries.snapshot(s)
  const callId = String(snap.events.find((e) => e.type === 'tool.call')?.data.callId)
  expect(snap.task?.fileChoices).toBeUndefined()
  expect(snap.task?.permission?.toolId).toBe('files.read')
  expect(snap.fileReceipts).toBeUndefined()
  expect(JSON.stringify([snap.events, await r.log.search(s), await r.audit.search(s)])).not.toContain('订单.ts')
  expect(await r.queries.toolCall(s, callId)).toMatchObject({
    params: { keyword: '退款', extension: 'ts' },
    result: { count: 1 },
  })
  expect(reads).toBe(0)
  await approve('files.read', 'src/订单.ts')
  const done = await r.queries.snapshot(s)
  expect(done.messages.at(-1)?.content).toContain('已交付')
  expect(done.messages.at(-1)?.content).not.toContain('周报')
  expect(reads).toBe(1)
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([
    { tool: 'files.search', filter: { extension: 'ts', mode: 'any', keyword: '退款' } },
    { tool: 'files.read', relativePath: 'src/订单.ts' },
  ])
})
test('通用检索独立于周报和正文读取，可单独启用，拒绝手工提交选择', async () => {
  await r.stop()
  await app.close()
  r = await createRuntime(db, demoProvider, '../../plugins', ['files'], { bindings: ['files.search'] })
  ;({ app } = await createHttpApp({ db, runtime: r, origin: 'http://localhost:3210' }))
  await app.listen(0, '127.0.0.1')
  url = (await app.getUrl()).replace('http:', 'ws:') + '/api/device'
  await r.start()
  await pairReady()
  files = [{ path: '发票.PDF', modified: 400, size: 10000000 }]
  const s = await ask('列出所有 PDF 文件')
  const choices = (await r.queries.snapshot(s)).task!.fileChoices!
  expect(choices).toMatchObject({ canRead: false, files })
  await expect(r.commands.submit(s, 'choose', '/choose ' + choices.callId + ' 0')).rejects.toThrow('STALE_REVISION')
  await ask('读取文件 订单.txt')
  expect(reads).toBe(0)
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([
    { tool: 'files.search', filter: { extension: 'pdf', mode: 'name', keyword: '' } },
  ])
})
test('显式读取普通文本限定为本轮相对路径并拒绝越界', async () => {
  await pairReady()
  const s = await ask('读取文件 config/local.json')
  expect((await r.queries.snapshot(s)).messages.at(-1)?.content).toContain('已交付')
  await ask('读取文件 ../outside.txt')
  await ask('读取文件 .hidden')
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([
    { tool: 'files.read', relativePath: 'config/local.json' },
  ])
})
test('等待候选时可在通用文件和周报之间切换，不沿用旧工具和旧选择', async () => {
  await pairReady()
  files = [{ path: '预算.csv', modified: 200 }]
  const s = await ask('列出文件名包含预算的文件')
  const first = (await r.queries.snapshot(s)).task!.fileChoices!
  expect(first.toolId).toBe('files.search')
  files = [{ path: '周报.md', modified: 201 }]
  await r.commands.submit(s, randomUUID(), '列出周报目录里的文件')
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.fileChoices?.toolId).toBe('reports.search')
  await expect(r.commands.submit(s, randomUUID(), '/choose ' + first.callId + ' 0')).rejects.toThrow('STALE_REVISION')
  await r.commands.submit(s, randomUUID(), '列出文件名包含周报的文件')
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.fileChoices?.toolId).toBe('files.search')
  await r.commands.submit(s, randomUUID(), '总结第50周周报')
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  expect(frames.filter((f) => f.type === 'read').map((f) => f.tool)).toEqual([
    'files.search',
    'reports.search',
    'files.search',
    'reports.search',
    'reports.read',
  ])
})

const realRequest = demoProvider.request.bind(demoProvider)
function selectWith(...rounds: number[][]) {
  const selections: string[] = [],
    answers: string[] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose === 'selection') {
      selections.push(JSON.stringify(messages))
      return { kind: 'selection', indices: rounds.shift() ?? [] }
    }
    if (purpose === 'decision') answers.push(JSON.stringify(messages))
    return realRequest(purpose, messages, ...args)
  })
  return { selections, answers }
}
test('首轮只看可读候选，随后结合已读正文决定结束，一次汇总并清理候选', async () => {
  await pairReady()
  files = [
    { path: '归档.pdf', modified: 500 },
    { path: '大文件.log', modified: 400, size: 70000 },
    { path: '最新.ts', modified: 300, line: 2 },
    { path: '无关.txt', modified: 200 },
    { path: '文档/说明.txt', modified: 100 },
  ]
  const { selections, answers } = selectWith([4, 2])
  const s = await ask('搜索包含退款的文件并总结原因')
  const snap = await r.queries.snapshot(s)
  expect(selections).toHaveLength(2)
  const second = JSON.parse(JSON.parse(selections[1]!)[1].content)
  expect(second.files).toMatchObject([
    { path: '大文件.log', index: 1 },
    { path: '无关.txt', index: 3 },
  ])
  expect(second.read).toMatchObject([
    { path: '文档/说明.txt', text: expect.stringContaining('已交付') },
    { path: '最新.ts', text: expect.stringContaining('已交付') },
  ])
  expect(selections[1]).not.toMatch(/rootId|callId|providerCallId|归档.pdf/)
  expect(selections[0]).toContain('大文件.log')
  expect(selections[0]).toContain('文档/说明.txt')
  expect(selections[0]).toContain('总结原因')
  expect(selections[0]).not.toMatch(/归档.pdf|已交付|rootId/)
  expect(frames.filter((f) => f.type === 'read')).toMatchObject([
    { tool: 'files.search', filter: { keyword: '退款' } },
    { tool: 'files.read', relativePath: '文档/说明.txt' },
    { tool: 'files.read', relativePath: '最新.ts' },
  ])
  const selectedRead = snap.events.findLast((e) => e.type === 'tool.call')!
  expect(await r.queries.toolCall(s, String(selectedRead.data.callId))).toMatchObject({ selected: { line: 2 } })
  expect(answers).toHaveLength(1)
  expect(answers[0]).not.toMatch(/无关\.txt|rootId|a{32}/)
  expect(snap.task?.status).toBe('completed')
  expect(snap.task?.fileChoices).toBeUndefined()
  expect(snap.messages.at(-1)?.content).toContain('文档/说明.txt')
  expect(snap.messages.at(-1)?.content).toContain('最新.ts')
  const log = await r.log.search(s)
  expect(log.map((l) => l.purpose)).toEqual(['selection', 'selection', 'decision'])
  expect(log[1]?.resultRefs).toEqual([...log[0]!.resultRefs, ...log[2]!.resultRefs])
  expect(log[2]?.resultRefs).toHaveLength(2)
  expect(snap.events.findLast((e) => e.data.action === 'selection')?.data).toMatchObject({
    read: 2,
    candidates: 2,
    count: 0,
  })
  expect(JSON.stringify([snap.events, log, await r.audit.search(s)])).not.toMatch(/最新.ts|说明.txt|无关.txt|已交付/)
  expect(
    (
      await db
        .sql()
        .query("SELECT result FROM task_reads WHERE conversation_id=$1 AND result ? 'sealed'", [s.conversationId])
    ).rows,
  ).toHaveLength(0)
})
test.each(['openai', 'anthropic'])('%s 根据日志正文续读相关源码，保留未读候选并完成汇总', async (format) => {
  await pairReady()
  files = ['错误.log', '退款.ts', '账户.ts', '历史.txt'].map((path, i) => ({ path, modified: 40 - i }))
  fileText = '退款失败，来源为 账户.ts'
  const calls: string[] = []
  const transport: typeof fetch = async (_url, init) => {
    const { messages, tools } = JSON.parse(String(init?.body))
    const selecting = (tools[0].function?.name ?? tools[0].name) === 'aria_select_files'
    const name = selecting ? 'aria_select_files' : 'aria_finish'
    calls.push(name)
    let input
    if (selecting) {
      const { files: unread, read } = JSON.parse(messages.at(-1).content)
      const target = read.length === 0 ? '错误.log' : read[0].text.split('来源为 ')[1]
      const next = unread.find((file: { path: string }) => file.path === target)
      input = { indices: next ? [next.index] : [] }
    } else {
      const request = JSON.stringify(messages)
      expect(request).toContain('错误.log')
      expect(request).toContain('账户.ts')
      expect(request).not.toMatch(/退款.ts|历史.txt/)
      input = { text: '已核对日志和关联源码。' }
    }
    return Response.json(
      format === 'openai'
        ? {
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  tool_calls: [
                    { id: 'response', type: 'function', function: { name, arguments: JSON.stringify(input) } },
                  ],
                },
              },
            ],
          }
        : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'response', name, input }] },
    )
  }
  const provider = (format === 'openai' ? openAIProvider : anthropicProvider)('test', 'test', transport)
  vi.spyOn(demoProvider, 'request').mockImplementation(provider.request)
  const s = await ask('搜索包含退款的文件并分析失败原因')
  const snap = await r.queries.snapshot(s)
  expect(calls).toEqual(['aria_select_files', 'aria_select_files', 'aria_select_files', 'aria_finish'])
  expect(frames.filter((f) => f.tool === 'files.read').map((f) => f.relativePath)).toEqual(['错误.log', '账户.ts'])
  expect(snap.messages.at(-1)?.content).toBe('已核对日志和关联源码。')
  expect(snap.task?.status).toBe('completed')
})
test('模型跨轮选读的文件逐个授权，批准下一份后仍能核验并汇总前面的回执', async () => {
  const { selections } = selectWith([0], [1])
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  files = [
    { path: '甲.csv', modified: 20 },
    { path: '乙.log', modified: 10 },
  ]
  const s = await ask('grep 退款')
  for (const [i, tool, path] of [
    [0, 'files.search', '退款'],
    [0, 'files.read', '甲.csv'],
    [1, 'files.read', '乙.log'],
  ] as const) {
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.fileChoices).toBeUndefined()
    expect(reads).toBe(i)
    const card = snap.task!.permission!
    expect(card.toolId).toBe(tool)
    expect(card.resource).toContain(path)
    if (tool === 'files.search') expect(card.destination).toContain('模型')
    await r.commands.decide(s, {
      actionId: randomUUID(),
      requestId: card.requestId,
      revision: card.revision,
      choice: 'once',
    })
    await r.idle()
  }
  expect(reads).toBe(2)
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  expect(selections).toHaveLength(2)
  expect((await r.log.search(s)).at(-1)?.resultRefs).toHaveLength(2)
})
for (const batches of [true, false]) {
  test(batches ? '一次可选读十份文件' : '连续十轮根据前一轮的文件内容续读，不消耗通用对话步数', async () => {
    await pairReady()
    files = Array.from({ length: 10 }, (_, i) => ({ path: '材料' + i + '.txt', modified: 100 - i }))
    const indices = files.map((_, i) => 9 - i)
    const { selections, answers } = selectWith(...(batches ? [indices] : indices.map((i) => [i])))
    const s = await ask('grep 材料')
    expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
    expect(selections).toHaveLength(batches ? 1 : 10)
    for (const [round, selection] of selections.entries()) {
      const input = JSON.parse(JSON.parse(selection)[1].content)
      expect(input.files.map((f: { index: number }) => f.index)).toEqual(indices.slice(round).reverse())
      expect(input.read.map((f: { path: string }) => f.path)).toEqual(
        indices.slice(0, round).map((i) => files[i]!.path),
      )
    }
    expect(frames.filter((f) => f.tool === 'files.search')).toHaveLength(1)
    expect(frames.filter((f) => f.tool === 'files.read').map((f) => f.relativePath)).toEqual(
      indices.map((i) => files[i]!.path),
    )
    expect(answers).toHaveLength(1)
    expect((await r.log.search(s)).at(-1)?.resultRefs).toHaveLength(10)
  })
}
test('续读判断超出上下文时，仍能根据命中行附近的摘录追加文件', async () => {
  await pairReady()
  fileText = '前'.repeat(9000) + '\n退款需要复核\n' + '后'.repeat(9000)
  files = ['甲.log', '乙.log', '丙.log'].map((path, i) => ({
    path,
    modified: 20 - i,
    size: Buffer.byteLength(fileText),
    line: 2,
  }))
  const { selections } = selectWith([1], [2], [])
  const s = await ask('grep 退款')
  const snap = await r.queries.snapshot(s)
  expect(reads).toBe(2)
  expect(selections).toHaveLength(3)
  for (const choice of selections.slice(1)) {
    expect(Buffer.byteLength(choice) + 512 + 256).toBeLessThanOrEqual(32768)
    for (const part of JSON.parse(JSON.parse(choice)[1].content).read) {
      expect(part.excerpt).toBe(true)
      expect(part.text).toContain('退款需要复核')
    }
  }
  expect(snap.task?.status).toBe('completed')
  expect(snap.messages.at(-1)?.content).toContain('以下回答基于文件摘录')
  expect(JSON.stringify([snap.events, await r.log.search(s), await r.audit.search(s)])).not.toContain('退款需要复核')
})
test('演示模式可读取整组 64 份匹配文件，每份保留展示空间且答复符合消息长度限制', async () => {
  await pairReady()
  fileText = 'demo'.repeat(200)
  files = Array.from({ length: 64 }, (_, i) => ({ path: '材料' + i + '.txt', modified: 100 - i, size: 800, line: 1 }))
  const s = await ask('grep demo')
  const snap = await r.queries.snapshot(s)
  expect(snap.task?.status).toBe('completed')
  expect(reads).toBe(64)
  expect((await r.log.search(s)).map((req) => req.purpose)).toEqual(['selection', 'decision'])
  const reply = snap.messages.at(-1)!.content
  expect(reply.length).toBeLessThanOrEqual(32000)
  expect(reply).toContain('展示内容已截断')
  for (const f of files) expect(reply).toContain(f.path)
})
test('用户在续读判断过程中停止，迟到的选择不触发额外读取和汇总', async () => {
  await pairReady()
  files = ['一.txt', '二.txt'].map((path, i) => ({ path, modified: 20 - i }))
  const waiting = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'selection') return realRequest(purpose, messages, ...args)
    if (!reads) return { kind: 'selection', indices: [0] }
    waiting.resolve()
    await resume.promise
    return { kind: 'selection', indices: [1] }
  })
  const s = { ...owner, conversationId: await r.commands.create(owner) }
  await r.commands.submit(s, randomUUID(), 'grep 测试')
  await waiting.promise
  try {
    await r.commands.submit(s, randomUUID(), '/stop')
  } finally {
    resume.resolve()
  }
  await r.idle()
  expect(reads).toBe(1)
  expect((await r.queries.snapshot(s)).task?.status).toBe('cancelled')
  expect((await r.log.search(s)).map((req) => req.status)).toEqual(['succeeded', 'cancelled'])
})
test('续读时混入已读编号，重试仍无效则只汇总已有回执', async () => {
  await pairReady()
  files = ['甲.txt', '乙.txt'].map((path, i) => ({ path, modified: 20 - i }))
  const { answers } = selectWith([0], [1, 0], [0])
  const s = await ask('grep 测试')
  const snap = await r.queries.snapshot(s)
  expect(reads).toBe(1)
  expect(snap.task?.status).toBe('completed')
  expect(snap.events.findLast((e) => e.type === 'step.failed')?.data).toMatchObject({
    action: 'selection',
    read: 1,
    reason: 'INVALID_RESPONSE',
  })
  expect(answers).toHaveLength(1)
  expect(answers[0]).not.toContain('乙.txt')
})
test('模型不能选择越界、重复或不可读的候选，拒绝整组且保留手动列表', async () => {
  await pairReady()
  files = ['一.txt', '二.txt', '三.txt', '四.txt', '五.pdf'].map((path, i) => ({ path, modified: 100 - i }))
  for (const indices of [[0, 99], [0, 0], [4], []]) {
    vi.restoreAllMocks()
    const { selections } = selectWith(indices)
    const s = await ask('grep 测试')
    expect(selections.length).toBeGreaterThan(0)
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.fileChoices?.files).toHaveLength(5)
    expect(reads).toBe(0)
  }
})
test('检索结果截断、仅列表、无可读候选时不发送元数据，也不自动读取', async () => {
  await pairReady()
  const { selections } = selectWith([0])
  files = [{ path: '甲.txt', modified: 1 }]
  for (const q of ['find *', '列出所有文件', '只查找文件名包含甲的文件', '搜索包含退款的文件，只返回路径']) {
    const s = await ask(q)
    expect((await r.queries.snapshot(s)).task?.fileChoices).toBeDefined()
  }
  truncated = true
  await ask('grep 甲')
  truncated = false
  files = [{ path: '一.pdf', modified: 1 }]
  await ask('find 一')
  expect(selections).toHaveLength(0)
  expect(reads).toBe(0)
})
test('周报摘要多份命中时可由模型选择，明确列目录时保留列表', async () => {
  await pairReady()
  files = [
    { path: '一.md', modified: 10 },
    { path: '二.md', modified: 9 },
  ]
  const { selections } = selectWith([1])
  const s = await ask('总结周报')
  expect(selections).toHaveLength(2)
  expect((await r.queries.snapshot(s)).task?.status).toBe('completed')
  expect(frames.filter((f) => f.tool === 'reports.read')).toMatchObject([{ relativePath: '二.md' }])
})
test('选读模型在途时撤销目录，迟到的编号不能触发读取', async () => {
  await pairReady()
  files = [{ path: '甲.csv', modified: 20 }]
  const start = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>()
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'selection') return realRequest(purpose, messages, ...args)
    start.resolve()
    await resume.promise
    return { kind: 'selection', indices: [0] }
  })
  const work = ask('grep 退款')
  await start.promise
  try {
    await r.devices.change(owner, { kind: 'unbind', rootId: root.id, revision: (await state()).revision })
  } finally {
    resume.resolve()
  }
  const s = await work
  const snap = await r.queries.snapshot(s)
  expect(snap.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('SEARCH_EXPIRED')
  expect(snap.task?.fileChoices).toBeUndefined()
  expect(reads).toBe(0)
})
test('拒绝第二份文件后不再读取余下文件或调用汇总，旧候选不可手动提交', async () => {
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  files = ['甲.txt', '乙.txt', '丙.txt'].map((path, i) => ({ path, modified: 100 - i }))
  const s = await ask('grep 退款')
  const search = (await r.queries.snapshot(s)).task!.permission!.callId
  for (const choice of ['once', 'once', 'deny'] as const) {
    const card = (await r.queries.snapshot(s)).task!.permission!
    await r.commands.decide(s, { actionId: randomUUID(), requestId: card.requestId, revision: card.revision, choice })
    await r.idle()
  }
  expect(reads).toBe(1)
  expect((await r.log.search(s)).map((e) => e.purpose)).toEqual(['selection'])
  await expect(r.commands.submit(s, randomUUID(), '/choose ' + search + ' 2')).rejects.toThrow('STALE_REVISION')
})

test('旧版日历绑定升级后保留原目标，设备只收到一次创建，掉线后只发核对请求', async () => {
  await r.stop()
  await app.close()
  r = await createRuntime(db, demoProvider, '../../plugins', ['calendar'], {
    receiptKey: Buffer.alloc(32, 1),
    bindings: ['calendar.create', 'calendar.free_busy'],
  })
  ;({ app } = await createHttpApp({ db, runtime: r, origin: 'http://localhost:3210' }))
  await app.listen(0, '127.0.0.1')
  url = (await app.getUrl()).replace('http:', 'ws:') + '/api/device'
  await r.start()
  const calendar = { id: 'c'.repeat(32), alias: '工作日历' }
  const connectCalendar = async (code?: string) => {
    const ws = (socket = new WebSocket(url))
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      frames.push(m)
      const send = (v: object) => ws.send(JSON.stringify(v))
      if (m.type === 'challenge')
        send({
          type: 'hello',
          name: '测试 Mac',
          code,
          publicKey,
          signature: sign(null, Buffer.from('aria-v1|' + m.nonce), keys.privateKey).toString('hex'),
          root: null,
          tool: 'reports.read',
          version: '1.0.0',
          calendarVersion: '1.0.0',
          systemCalendar: !code,
          calendar,
        })
      if (m.type === 'policy') send({ type: 'synced', syncId: m.syncId, revision: m.revision })
      if (m.type === 'calendar') {
        if (m.mode === 'create') return ws.terminate()
        const result = m.mode === 'probe' ? { code: 'FREE', start: m.params.start } : { code: 'OK', receiptId: 'evt_2' }
        if (m.mode === 'lookup')
          send({
            type: 'calendarResult',
            requestId: m.requestId,
            deviceId: m.deviceId,
            callId: m.callId,
            revision: m.revision,
            ...result,
          })
        send({
          type: 'calendarResult',
          requestId: m.requestId,
          deviceId: m.deviceId,
          callId: m.callId,
          revision: m.revision,
          ...result,
        })
      }
    })
    await once(ws, 'open')
  }
  await connectCalendar((await r.devices.issue(owner)).code)
  await expect.poll(async () => !!(await state()).pending).toBe(true)
  await r.devices.change(owner, { kind: 'confirm', fingerprint: (await state()).pending!.fingerprint })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const text = '明天下午三点安排一小时写周报'
  await ask(text)
  expect(frames.some((f) => f.type === 'calendar')).toBe(false)
  await r.devices.change(owner, { kind: 'bindCalendar', calendarId: calendar.id, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const s = await ask(text)
  const w = (await r.queries.snapshot(s)).task!.write!
  await r.actions.act(s, { callId: w.callId, revision: w.revision, actionId: randomUUID(), choice: 'confirm' })
  await r.idle()
  expect((await r.queries.snapshot(s)).task?.status).toBe('reconciling')
  await connectCalendar()
  await expect.poll(async () => (await r.queries.snapshot(s)).task?.status).toBe('completed')
  expect(await state()).toMatchObject({ calendar, calendarBound: true })
  const calls = frames.filter((f) => f.type === 'calendar')
  expect(calls.map((c) => c.mode)).toEqual(['probe', 'create', 'lookup'])
  expect(calls[0]!.params).not.toHaveProperty('title')
  expect(calls[1]!.params).toMatchObject({ title: '写周报' })
  expect(calls[2]).not.toHaveProperty('params')
  expect(calls[2]?.callId).toBe(w.callId)
  await expect.poll(async () => (await r.audit.search(s)).filter((e) => e.code === 'LATE_OR_REPEATED').length).toBe(1)
  expect((await r.queries.snapshot(s)).messages.filter((m) => m.role === 'assistant')).toHaveLength(1)
})

test('目录授权与启用文件检索一并提交，失败回滚且保留子开关和其它助手设置', async () => {
  scoped = direct = true
  await pair(true)
  for (const [principal, id] of [
    [life, 'files'],
    [owner, 'files.read'],
    [owner, 'files.search'],
    [owner, 'files'],
  ] as const) {
    await r.plugins.change(principal, { id, enabled: false, revision: (await state()).revision })
  }
  const { revision } = await state()
  const change = {
    confirm: true as const,
    version: 0,
    revision,
    forConversation: true as const,
    directory: { rootId: root.id, path: '进度', identity },
    enableFilePlugin: true as const,
  }
  await expect(r.devices.selectDirectory(owner, { ...change, revision: revision - 1 })).rejects.toThrow(
    'STALE_REVISION',
  )
  await expect(r.devices.selectDirectory(owner, { ...change, version: 1 })).rejects.toThrow('DIRECTORY_CHANGED')
  await expect(
    r.devices.selectDirectory(owner, { ...change, directory: { ...change.directory, identity: 'bad' } }),
  ).rejects.toThrow('ROOT_CHANGED')
  await expect(
    r.devices.selectDirectory(owner, { revision, version: 0, confirm: true, directory: null, enableFilePlugin: true }),
  ).rejects.toThrow('INVALID_MESSAGE')
  // Fail the plugin audit after the directory write. Neither change may survive.
  await db.sql().query("ALTER TABLE audit_security ADD CONSTRAINT reject_enable CHECK (event <> 'plugin.enabled')")
  await expect(r.devices.selectDirectory(owner, change)).rejects.toThrow('AUDIT_FAILED')
  expect(await r.queries.list(owner)).toHaveLength(0)
  expect((await db.sql().query('SELECT * FROM access_directories')).rows).toHaveLength(0)
  expect(await state()).toMatchObject({ revision, filePluginDisabled: true })
  expect((await state()).history.some((e) => e.event === 'directory.selected')).toBe(false)
  await db.sql().query('ALTER TABLE audit_security DROP CONSTRAINT reject_enable')
  const conversationId = await r.devices.selectDirectory(owner, change)
  expect(await r.queries.snapshot({ ...owner, conversationId })).toMatchObject({
    fileScope: { version: 1, state: 'selected', path: '进度' },
    messages: [],
  })
  const panel = await r.plugins.list(owner)
  expect(panel.revision).toBe(revision + 1)
  expect(panel.history[0]).toMatchObject({ event: 'plugin.enabled', reference: 'files', assistantId: 'main' })
  expect(panel.plugins.find((p) => p.id === 'files')).toMatchObject({
    enabled: true,
    tools: [{ enabled: false }, { enabled: false }],
  })
  expect(await state()).toMatchObject({ bound: false, filePluginDisabled: false, device: { online: true } })
  expect(await r.devices.status(life)).toMatchObject({ filePluginDisabled: true })
  expect(frames.filter((f) => f.type === 'read' || f.type === 'write')).toHaveLength(0)
})

test('新对话先选目录时同时保存指定模型，任一配置过期均不创建对话', async () => {
  scoped = direct = true
  await pairReady()
  const model = {
    id: 'local:' + randomUUID(),
    local: { format: 'openai' as const, contextWindow: 32000, maxOutputTokens: 2048 },
    revision: (await r.modelSettings.list(owner)).revision,
    confirm: true as const,
    modelRouteId: r.modelFor('main').modelRouteId,
  }
  const change = {
    confirm: true as const,
    version: 0,
    revision: (await state()).revision,
    forConversation: true as const,
    directory: { rootId: root.id, path: '进度', identity },
    model,
  }
  await expect(r.devices.selectDirectory(owner, { ...change, model: { ...model, revision: -1 } })).rejects.toThrow(
    'STALE_REVISION',
  )
  await expect(r.devices.selectDirectory(owner, { ...change, version: 1 })).rejects.toThrow('DIRECTORY_CHANGED')
  expect(await r.queries.list(owner)).toHaveLength(0)
  const conversationId = await r.devices.selectDirectory(owner, change)
  expect(await r.queries.snapshot({ ...owner, conversationId })).toMatchObject({
    conversationModel: { id: model.id, deviceAllowed: false },
    fileScope: { version: 1, state: 'selected', path: '进度' },
    messages: [],
  })
  await expect(r.devices.selectDirectory(owner, { ...change, version: 1 }, conversationId)).rejects.toThrow(
    'INVALID_MESSAGE',
  )
})

test('会话范围绑定选中的根和目录身份，旧客户端、过期窗口、其他助手及重新绑定均不能扩大', async () => {
  await pairReady()
  const request = { revision: (await state()).revision, rootId: root.id, path: '' }
  await expect(r.devices.browse(owner, request)).rejects.toThrow('DEVICE_UPDATE_REQUIRED')
  scoped = true
  socket.terminate()
  await connect()
  await expect
    .poll(async () => {
      const d = await state()
      return d.directoriesSupported && d.device?.online
    })
    .toBe(true)
  const revision = (await state()).revision
  const query = { revision, rootId: secondRoot.id, path: '进度' }
  await expect(r.devices.browse(owner, query)).rejects.toThrow('PERMISSION_DENIED')
  for (const path of ['/', 'a/../b', '.git', 'a//b', 'a\\b', 'x\u202e'])
    await expect(r.devices.browse(owner, { ...request, revision, path })).rejects.toThrow('INVALID_MESSAGE')
  await r.devices.change(owner, { kind: 'bind', revision, rootId: secondRoot.id })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const change = {
    confirm: true as const,
    version: 0,
    revision: (await state()).revision,
    directory: { rootId: secondRoot.id, path: '进度', identity },
  }
  await expect(
    r.devices.selectDirectory(owner, { ...change, directory: { ...change.directory, identity: 'bad' } }),
  ).rejects.toThrow('ROOT_CHANGED')
  const id = await r.devices.selectDirectory(owner, change)
  const scope = { ...owner, conversationId: id }
  await expect(r.devices.selectDirectory(life, change, id)).rejects.toThrow('NOT_FOUND')
  await expect(r.devices.selectDirectory(owner, change, id)).rejects.toThrow('DIRECTORY_CHANGED')
  await expect(r.commands.submit(scope, randomUUID(), 'grep 支付')).rejects.toThrow('DIRECTORY_CHANGED')
  const committed = async () => r.commands.submit(scope, randomUUID(), '总结周报 50.md', undefined, 1)
  await committed()
  await r.idle()
  expect(frames.find((f) => f.type === 'read')).toMatchObject({
    rootId: secondRoot.id,
    directory: { path: '进度', identity },
    relativePath: '50.md',
  })
  expect((await r.queries.snapshot(scope)).fileScope).toEqual({
    directories: [{ rootId: secondRoot.id, alias: secondRoot.alias, path: '进度', identity }],
    root: secondRoot,
    path: '进度',
    version: 1,
    state: 'selected',
  })
  const other = await ask('总结周报 50.md')
  expect(frames.findLast((f) => f.type === 'read')).toMatchObject({ rootId: root.id })
  expect((await r.queries.snapshot(other)).fileScope).toBeUndefined()
  await r.devices.change(owner, { kind: 'unbind', revision: change.revision, rootId: secondRoot.id })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  await r.devices.change(owner, { kind: 'bind', revision: (await state()).revision, rootId: secondRoot.id })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect((await r.queries.snapshot(scope)).fileScope).toEqual({ version: 2, state: 'revoked' })
  await expect(committed()).rejects.toThrow('DIRECTORY_CHANGED')
  await r.commands.submit(other, randomUUID(), '总结周报 51.md')
  await r.idle()
  expect(reads).toBe(3)
  expect(JSON.stringify((await state()).history)).not.toContain('进度')
  await r.commands.remove(scope)
  expect((await db.sql().query('SELECT * FROM access_directories')).rows).toHaveLength(0)
})

test('多目录一次提交，部分核对失败或旧窗口不能覆盖，移除首根只缩小对应会话范围', async () => {
  scoped = direct = true
  await pair(true)
  const revision = (await state()).revision
  const directory = { rootId: root.id, path: '甲', identity }
  const other = { rootId: secondRoot.id, path: '乙', identity }
  const change = {
    confirm: true as const,
    forConversation: true as const,
    revision,
    version: 0,
    directory,
    additional: [other],
  }
  await expect(r.devices.selectDirectory(owner, change)).rejects.toThrow('DEVICE_UPDATE_REQUIRED')
  socket.terminate()
  multi = true
  await connect()
  await expect.poll(async () => (await state()).multipleDirectoriesSupported).toBe(true)
  const id = await r.devices.selectDirectory(owner, change)
  const scope = { ...owner, conversationId: id }
  const saved = async () => (await r.queries.snapshot(scope)).fileScope
  const original = await saved()
  expect(original).toMatchObject({ version: 1, directories: [directory, other] })
  expect((await state()).roots.every((r) => !r.bound)).toBe(true)
  const update = { ...change, version: 1 }
  await expect(
    r.devices.selectDirectory(owner, { ...update, additional: [{ ...other, identity: 'f'.repeat(64) }] }, id),
  ).rejects.toThrow('ROOT_CHANGED')
  for (const path of ['甲', '甲/子目录', '']) {
    await expect(
      r.devices.selectDirectory(owner, { ...update, additional: [{ ...directory, path }] }, id),
    ).rejects.toThrow('DIRECTORY_OVERLAP')
  }
  await expect(r.devices.selectDirectory(owner, { ...update, additional: Array(16).fill(other) }, id)).rejects.toThrow(
    'INVALID_MESSAGE',
  )
  await expect(r.devices.selectDirectory(owner, change, id)).rejects.toThrow('DIRECTORY_CHANGED')
  expect(await saved()).toEqual(original)
  await expect.poll(() => frames.findLast((f) => f.type === 'directoryScopes')?.scopes).toHaveLength(2)
  await r.commands.submit(scope, randomUUID(), '读取文件 其它资料/乙/说明.txt', undefined, 1)
  await r.idle()
  expect(frames.findLast((f) => f.type === 'read')).toMatchObject({ rootId: root.id, additional: [other] })
  expect((await db.sql().query('SELECT roots FROM access_sensitive WHERE conversation_id=$1', [id])).rows).toEqual([
    { roots: [secondRoot.id] },
  ])
  socket.terminate()
  await connect(undefined, true, null)
  await expect.poll(saved).toMatchObject({ version: 2, state: 'selected', directories: [other] })
  await expect.poll(() => frames.findLast((f) => f.type === 'directoryScopes')?.scopes).toHaveLength(1)
  await expect(r.commands.submit(scope, randomUUID(), '读取文件 说明.txt', undefined, 1)).rejects.toThrow(
    'DIRECTORY_CHANGED',
  )
  await r.commands.submit(scope, randomUUID(), '读取文件 说明.txt', undefined, 2)
  await r.idle()
  expect(reads).toBe(2)
  expect(frames.findLast((f) => f.type === 'read')).toMatchObject({ rootId: secondRoot.id, relativePath: '说明.txt' })
  expect(JSON.stringify((await state()).history)).not.toContain('说明.txt')
})
test('多目录候选必须带有授权的来源前缀，拒绝未限定路径', async () => {
  scoped = direct = multi = true
  await pair(true)
  const revision = (await state()).revision
  const id = await r.devices.selectDirectory(owner, {
    confirm: true,
    version: 0,
    revision,
    forConversation: true,
    directory: { rootId: root.id, path: '甲', identity },
    additional: [{ rootId: secondRoot.id, path: '乙', identity }],
  })
  const scope = { ...owner, conversationId: id }
  files = [{ path: '其它资料/乙组/示例.md', modified: 1 }]
  await r.commands.submit(scope, randomUUID(), 'grep 示例', undefined, 1)
  await r.idle()
  expect((await r.queries.snapshot(scope)).events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe(
    'INVALID_OUTPUT',
  )
  expect(reads).toBe(0)
})
test('会话可从未绑定的根直接获权，默认范围不变，撤销和重新连接均按会话核对', async () => {
  scoped = direct = true
  await pair(true)
  const revision = (await state()).revision
  const query = { rootId: root.id, revision, path: '进度' }
  await expect(r.devices.browse(owner, query)).rejects.toThrow('PERMISSION_DENIED')
  const page = await r.devices.browse(owner, { ...query, forConversation: true })
  expect(page.identity).toBe(identity)
  const change = {
    confirm: true as const,
    version: 0,
    revision,
    directory: { rootId: root.id, path: '进度', identity },
  }
  await expect(r.devices.selectDirectory(owner, change)).rejects.toThrow('PERMISSION_DENIED')
  const directChange = { ...change, forConversation: true as const }
  const id = await r.devices.selectDirectory(owner, directChange)
  const scope = { ...owner, conversationId: id }
  expect(await state()).toMatchObject({ bound: false, revision, roots: [{ bound: false }, { bound: false }] })
  await ask('总结周报 50.md')
  await ask('总结周报 50.md', life)
  expect(reads).toBe(0)
  await r.commands.submit(scope, randomUUID(), '总结周报 50.md', undefined, 1)
  await r.idle()
  expect(reads).toBe(1)
  expect(frames.findLast((f) => f.type === 'read')).toMatchObject({
    scopeId: expect.stringMatching(/^[0-9a-f]{64}$/),
    rootId: root.id,
    directory: { identity, path: '进度' },
  })
  await r.devices.change(owner, { kind: 'bind', revision, rootId: secondRoot.id })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  expect((await r.queries.snapshot(scope)).fileScope?.state).toBe('selected')
  socket.terminate()
  await expect.poll(async () => (await state()).device?.online).toBe(false)
  await connect()
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  await r.commands.submit(scope, randomUUID(), '总结周报 51.md', undefined, 1)
  await r.idle()
  expect(reads).toBe(2)
  socket.terminate()
  await connect(undefined, true, null)
  await expect.poll(async () => (await r.queries.snapshot(scope)).fileScope?.state).toBe('revoked')
  expect((await state()).roots).toEqual([{ ...secondRoot, bound: true }])
  await expect.poll(() => frames.findLast((f) => f.type === 'directoryScopes')?.scopes).toEqual([])
  expect(JSON.stringify((await state()).history)).not.toContain('进度')
})
test('会话目录确认不代替助手审批，删除后从设备清除授权摘要', async () => {
  scoped = direct = true
  await pair(true)
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const revision = (await state()).revision
  const change = {
    forConversation: true as const,
    confirm: true as const,
    version: 0,
    revision,
    directory: { rootId: secondRoot.id, path: '进度', identity },
  }
  const scope = { ...owner, conversationId: await r.devices.selectDirectory(owner, change) }
  await r.commands.submit(scope, randomUUID(), '总结周报 50.md', undefined, 1)
  await r.idle()
  const permission = (await r.queries.snapshot(scope)).task!.permission!
  expect(permission.resource).toContain('其它资料 / 进度 / 50.md')
  expect(reads).toBe(0)
  await expect(
    r.devices.selectDirectory(owner, { confirm: true, revision, version: 1, directory: null }, scope.conversationId),
  ).rejects.toThrow('MODEL_BUSY')
  await r.commands.decide(scope, {
    requestId: permission.requestId,
    revision: permission.revision,
    actionId: randomUUID(),
    choice: 'once',
  })
  await r.idle()
  expect(reads).toBe(1)
  expect((await state()).roots.every((root) => !root.bound)).toBe(true)
  expect(frames.findLast((f) => f.type === 'directoryScopes')?.scopes).toHaveLength(1)
  await r.commands.remove(scope)
  await expect.poll(() => frames.findLast((f) => f.type === 'directoryScopes')?.scopes).toEqual([])
})
test('选择器要求新版和当前连接，取消或断线都不能增加授权', async () => {
  scoped = true
  await pair(true)
  const revision = (await state()).revision
  await expect(r.devices.chooseDirectory(owner, revision)).rejects.toThrow('DEVICE_UPDATE_REQUIRED')
  await expect(r.devices.browse(owner, { revision, rootId: root.id, path: '', forConversation: true })).rejects.toThrow(
    'PERMISSION_DENIED',
  )
  direct = true
  socket.terminate()
  await connect()
  await expect.poll(async () => (await state()).conversationDirectoriesSupported).toBe(true)
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const pick = r.devices.chooseDirectory(owner, revision)
  await expect.poll(() => frames.some((f) => f.type === 'chooseDirectory')).toBe(true)
  const frame = frames.findLast((f) => f.type === 'chooseDirectory')!
  await expect(r.devices.chooseDirectory(owner, revision)).rejects.toThrow('RATE_LIMITED')
  socket.send(JSON.stringify({ ...frame, type: 'directoryPicked', code: 'CANCELLED' }))
  await expect(pick).resolves.toEqual({ rootId: null })
  const disconnected = expect(r.devices.chooseDirectory(owner, revision)).rejects.toThrow('DEVICE_OFFLINE')
  await expect.poll(() => frames.filter((f) => f.type === 'chooseDirectory').length).toBe(2)
  socket.terminate()
  await disconnected
  expect((await state()).bound).toBe(false)
  expect((await db.sql().query('SELECT * FROM access_directories')).rows).toHaveLength(0)
})
test('会话确认一次后，两次更换本机直连模型仍可检索、选读和汇总；关闭后停止读取', async () => {
  scoped = direct = true
  await pair(true)
  files = [
    { path: '项目.txt', modified: 40 },
    { path: '另一个.txt', modified: 30 },
  ]
  const change = {
    forConversation: true as const,
    confirm: true as const,
    revision: (await state()).revision,
    version: 0,
    directory: { rootId: root.id, path: '进度', identity },
  }
  const id = await r.devices.selectDirectory(owner, change)
  const scope = { ...owner, conversationId: id }
  const bodies: string[] = []
  const close = r.localModels.subscribe(scope, (notice) => {
    const job = r.localModels.claim(scope, notice.requestId, notice.routeId)
    if (!job) return
    bodies.push(JSON.stringify(job.body))
    const selecting = bodies.at(-1)!.includes('"name":"aria_select_files"')
    const hasRead = selecting && JSON.parse(JSON.parse(bodies.at(-1)!).messages.at(-1).content).read.length > 0
    const fn = {
      name: selecting ? 'aria_select_files' : 'aria_finish',
      arguments: JSON.stringify(selecting ? { indices: hasRead ? [] : [0] } : { text: '本机汇总' }),
    }
    const data = JSON.stringify({
      choices: [
        { finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'tool', type: 'function', function: fn }] } },
      ],
    })
    r.localModels.deliver(scope, notice.requestId, {
      ticket: job.ticket,
      seq: 0,
      status: 200,
      stream: false,
      done: true,
      data,
    })
  })
  try {
    for (const count of [1, 2]) {
      bodies.length = 0
      const route = (await r.queries.snapshot(scope)).conversationModel!
      await r.modelSettings.select(
        owner,
        {
          id: 'local:' + randomUUID(),
          local: { format: 'openai', contextWindow: 32000, maxOutputTokens: 2048 },
          revision: (await r.modelSettings.list(owner)).revision,
          confirm: true,
          modelRouteId: route.modelRouteId,
        },
        id,
      )
      const effort = count === 1 ? 'high' : undefined
      await r.commands.submit(scope, randomUUID(), 'grep 进展', undefined, 1, effort)
      await r.idle()
      expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toContain('本机汇总')
      expect(bodies.at(-1)).toContain('已交付')
      expect(bodies.filter((body) => body.includes('aria_select_files'))).toHaveLength(2)
      expect(bodies[1]).toContain('已交付')
      for (const body of bodies) {
        expect(JSON.parse(body).reasoning_effort).toBe(effort)
        expect(body).toContain('周报/进度')
        expect(body).not.toMatch(/rootId|deviceId|其它资料|a{32}|c{64}/)
      }
      expect(reads).toBe(count)
    }
    expect(frames.filter((f) => f.type === 'read').every((f) => JSON.stringify(f.directory).includes('进度'))).toBe(
      true,
    )
    await r.devices.selectDirectory(
      owner,
      { confirm: true, revision: change.revision, directory: null, version: 1 },
      id,
    )
    await r.commands.submit(scope, randomUUID(), 'grep 进展', undefined, 2)
    await r.idle()
    expect(frames.filter((f) => f.type === 'read')).toHaveLength(4)
  } finally {
    close()
  }
})

test('文件总数由设备直接统计，超过 64 条和扫描不完整均不显示候选或调用模型', async () => {
  await pairReady()
  for (const partial of [false, true]) {
    truncated = partial
    const s = await ask('已授权目录下的文件总数是多少？')
    const snap = await r.queries.snapshot(s)
    expect(snap.task?.status).toBe('completed')
    expect(snap.task?.fileChoices).toBeUndefined()
    expect(snap.messages.at(-1)?.content).toContain(partial ? '无法确认总数' : '共有 5142 个普通文件')
    expect(await r.log.search(s)).toHaveLength(0)
    expect(
      await r.queries.toolCall(s, String(snap.events.find((e) => e.type === 'tool.call')!.data.callId)),
    ).toMatchObject({ result: { count: 5142, range: partial ? '部分结果' : '完整' } })
  }
  expect(reads).toBe(0)
})

async function projectScope() {
  return {
    ...owner,
    conversationId: await r.devices.selectDirectory(owner, {
      confirm: true,
      version: 0,
      revision: (await state()).revision,
      directory: { rootId: root.id, path: '进度', identity },
    }),
  }
}
test('模型从意图识别起只收到当前会话的有效目录，切换、关闭、撤销后不沿用旧范围', async () => {
  scoped = direct = multi = metadata = true
  await pairReady()
  const seen: { purpose: string; system: string }[] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    seen.push({
      purpose,
      system: messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n'),
    })
    if (purpose === 'decision') return { kind: 'finish', text: '完成' }
    return realRequest(purpose, messages, ...args)
  })
  const scope = await projectScope()
  const check = async (version: number, directories: string[]) => {
    seen.length = 0
    await r.commands.submit(scope, randomUUID(), '当前授权了哪些目录？', undefined, version)
    await r.idle()
    expect(seen.map((m) => m.purpose)).toEqual(['intent', 'decision'])
    for (const { system } of seen) {
      if (directories.length) expect(system).toContain(JSON.stringify({ directories }))
      else expect(system).not.toContain('"directories"')
      for (const label of ['周报/进度', '其它资料'])
        if (!directories.includes(label)) expect(system).not.toContain(label)
      expect(system).not.toMatch(/rootId|deviceId|identity|a{32}|b{32}|c{64}/)
    }
  }
  await check(1, ['周报/进度'])
  seen.length = 0
  await ask('当前授权了哪些目录？')
  await ask('当前授权了哪些目录？', life)
  expect(seen).toHaveLength(4)
  for (const { system } of seen) expect(system).not.toMatch(/"directories"|周报|其它资料/)
  const select = async (version: number, directory: { rootId: string; path: string; identity: string } | null) =>
    r.devices.selectDirectory(
      owner,
      {
        confirm: true,
        ...(directory ? { forConversation: true as const } : {}),
        revision: (await state()).revision,
        version,
        directory,
      },
      scope.conversationId,
    )
  await select(1, { rootId: secondRoot.id, path: '', identity })
  await check(2, ['其它资料'])
  await select(2, null)
  await check(3, [])
  await select(3, { rootId: root.id, path: '进度', identity })
  await r.devices.change(owner, { kind: 'unbind', rootId: root.id, revision: (await state()).revision })
  await check(5, [])
  expect(frames.filter((f) => f.type === 'read')).toEqual([])
  expect(JSON.stringify((await db.sql().query('SELECT manifest FROM model_requests')).rows)).not.toMatch(
    /进度|其它资料/,
  )
})

test('只问授权范围时直接依据当前模型上下文回答，无需列出文件或扫描默认目录', async () => {
  metadata = scoped = direct = true
  await pairReady()
  const question = '我已授权的目录有哪些？'
  const other = await ask(question)
  expect((await r.queries.snapshot(other)).messages.at(-1)?.content).toContain('本会话尚未选择目录')
  const scope = await projectScope()
  await r.commands.submit(scope, randomUUID(), question, undefined, 1)
  await r.idle()
  const snap = await r.queries.snapshot(scope)
  expect(snap.messages.at(-1)?.content).toContain('周报/进度')
  expect(snap.messages.at(-1)?.content).not.toContain('其它资料')
  expect(frames.some((f) => f.type === 'read')).toBe(false)
})

test('自主浏览只在已选会话提供，关闭读取不提供元数据，禁读请求不能访问正文', async () => {
  metadata = scoped = direct = true
  await pairReady()
  const offered: string[][] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    offered.push((args[2] ?? []).map((t) => t.id))
    return { kind: 'finish', text: '完成' }
  })
  await ask('分析这个项目的结构')
  expect(offered.at(-1)).toEqual([])
  const scope = await projectScope()
  const submit = async (text: string, version = 1) => {
    await r.commands.submit(scope, randomUUID(), text, undefined, version)
    await r.idle()
    return offered.at(-1)
  }
  expect(await submit('分析这个项目的结构')).toEqual([
    'files.list',
    'files.search',
    'files.stat',
    'files.count',
    'files.read',
  ])
  expect(await submit('看看项目结构，不要读取正文')).toEqual(['files.list', 'files.stat', 'files.count'])
  expect(await submit('不要扫描，介绍一下编程')).toEqual([])
  expect(await submit('北京现在几点')).toEqual(expect.arrayContaining(['clock.now', 'files.list']))
  await r.plugins.change(owner, { id: 'files.read', enabled: false, revision: (await r.plugins.list(owner)).revision })
  expect(await submit('分析这个项目的结构')).toEqual(['files.count'])
  await r.devices.selectDirectory(
    owner,
    { confirm: true, revision: (await state()).revision, version: 1, directory: null },
    scope.conversationId,
  )
  expect(await submit('分析这个项目的结构', 2)).toEqual([])
  expect(frames.filter((f) => f.type === 'read')).toEqual([])
})

test('通用问答等待补充时重新启用文件插件，下一条消息即可浏览原授权目录', async () => {
  scoped = metadata = direct = true
  await pairReady()
  const scope = await projectScope()
  const toggle = async (enabled: boolean) =>
    r.plugins.change(owner, { id: 'files', enabled, revision: (await r.plugins.list(owner)).revision })
  await toggle(false)
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose === 'decision' && !args[2]?.length) return { kind: 'ask', text: '请提供项目文件。' }
    return realRequest(purpose, messages, ...args)
  })
  await r.commands.submit(scope, randomUUID(), '获取一下这个项目', undefined, 1)
  await r.idle()
  const before = await r.queries.snapshot(scope)
  expect(before.task).toMatchObject({ mode: 'general', status: 'waiting_input' })
  await toggle(true)
  await r.idle()
  expect((await r.queries.snapshot(scope)).messages).toEqual(before.messages)
  expect(frames.some((f) => f.type === 'read')).toBe(false)
  await r.commands.submit(scope, randomUUID(), '分析已授权的项目，给出改进意见', undefined, 1)
  await r.idle()
  const after = await r.queries.snapshot(scope)
  expect(after.fileScope).toEqual(before.fileScope)
  expect(after.messages.at(-1)?.content).toContain('index.ts')
})

test('自主浏览无需技能，先审批后派发，连续回执复核后交给模型，明细与审计不含正文', async () => {
  scoped = metadata = direct = true
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const scope = await projectScope()
  const inputs: string[] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    inputs.push(JSON.stringify({ messages, tools: args[2] }))
    const last = messages.at(-1)
    if (last?.role !== 'tool') return { kind: 'call', providerCallId: 'list', toolId: 'files.list', params: {} }
    if (last.toolId === 'files.list')
      return {
        kind: 'call',
        providerCallId: 'read',
        toolId: 'files.read',
        params: { relativePath: JSON.parse(last.content).files[0].path },
      }
    return { kind: 'finish', text: '分析完成' }
  })
  await r.commands.submit(scope, randomUUID(), '帮我分析这个项目的结构', undefined, 1)
  await r.idle()
  const first = await r.queries.snapshot(scope)
  expect(first.task).toMatchObject({
    mode: 'general',
    status: 'waiting_permission',
    stepBudget: { used: 1, limit: 32 },
  })
  expect(first.task?.permission?.operationId).toBe('files.list')
  expect(first.task?.permission?.resource).toContain('进度 / 浏览目录')
  expect(first.task?.permission?.destination).toContain('元数据')
  expect(frames.find((f) => f.type === 'read')).toBeUndefined()
  for (const choice of ['once', 'once'] as const) {
    const card = (await r.queries.snapshot(scope)).task!.permission!
    await r.commands.decide(scope, {
      choice,
      revision: card.revision,
      requestId: card.requestId,
      actionId: randomUUID(),
    })
    await r.idle()
  }
  const snap = await r.queries.snapshot(scope)
  expect(snap.messages.at(-1)?.content).toBe('分析完成')
  expect(snap.task?.fileChoices).toBeUndefined()
  expect(inputs).toHaveLength(3)
  expect(inputs.at(-1)).toContain('已交付')
  for (const input of inputs) expect(input).toContain('周报/进度')
  expect(inputs.join('')).not.toMatch(/rootId|deviceId|identity|其它资料|a{32}|c{64}/)
  const calls = snap.events.filter((e) => e.type === 'tool.call')
  expect(calls.map((e) => e.data.toolId)).toEqual(['files.list', 'files.read'])
  expect(await r.queries.toolCall(scope, String(calls[0]!.data.callId))).toMatchObject({
    toolId: 'files.list',
    params: { scope: '当前会话授权目录' },
    result: { count: 1, range: '最后一页' },
  })
  expect(frames.filter((f) => f.type === 'read').map((f) => f.directory)).toEqual([
    { path: '进度', identity },
    { path: '进度', identity },
  ])
  const audit = await r.audit.search(scope)
  expect(audit.filter((e) => e.event === 'tool.dispatched').map((e) => e.toolId)).toEqual(['files.list', 'files.read'])
  expect(JSON.stringify([audit, snap.events])).not.toMatch(/已交付|index\.ts/)
  expect(
    JSON.stringify(
      (await db.sql().query('SELECT result FROM task_reads WHERE conversation_id=$1', [scope.conversationId])).rows,
    ),
  ).not.toMatch(/sealed|index\.ts|已交付/)
})

test('自主浏览拒绝越界、伪造根和未知参数，旧设备不会把浏览当作递归搜索', async () => {
  scoped = true
  await pairReady()
  let params: Record<string, unknown> = {}
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    return { kind: 'call', providerCallId: 'list', toolId: 'files.list', params }
  })
  for (params of [
    { path: '../parent' },
    { path: '/private' },
    { path: '.hidden' },
    { rootId: secondRoot.id },
    { after: 'a/../b' },
    { shell: 'pwd' },
    {},
  ]) {
    const scope = await projectScope()
    await r.commands.submit(scope, randomUUID(), '分析这个项目的结构', undefined, 1)
    await r.idle()
    const snap = await r.queries.snapshot(scope)
    expect(snap.events.find((e) => e.type === 'tool.result')?.data.code).toBe(
      Object.keys(params).length ? 'INVALID_INPUT' : 'DEVICE_UPDATE_REQUIRED',
    )
  }
  expect(frames.some((f) => f.type === 'read')).toBe(false)
})

test('自主浏览被拒绝时不派发，也不把拒绝视为下次授权', async () => {
  scoped = direct = metadata = true
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const scope = await projectScope()
  for (let i = 0; i < 2; i++) {
    await r.commands.submit(scope, randomUUID(), '帮我分析这个项目的结构', undefined, 1)
    await r.idle()
    const card = (await r.queries.snapshot(scope)).task!.permission!
    expect(card.operationId).toBe('files.list')
    await r.commands.decide(scope, {
      choice: 'deny',
      revision: card.revision,
      requestId: card.requestId,
      actionId: randomUUID(),
    })
    await r.idle()
    expect((await r.audit.search(scope)).at(-1)).toMatchObject({ toolId: 'files.list', event: 'tool.denied' })
  }
  expect(frames.some((f) => f.type === 'read')).toBe(false)
})

test('插件草稿只在授权目录中按要求保存，确认前不写入，拒绝后不重试', async () => {
  writable = metadata = scoped = direct = true
  await pairReady()
  const scope = await projectScope()
  const send = async (text: string) => {
    await r.commands.submit(scope, randomUUID(), text, undefined, 1)
    await r.idle()
    return r.queries.snapshot(scope)
  }
  const writes = () => frames.filter((frame) => frame.type === 'write')
  for (const text of [
    '帮我创建一个提取会议记录的插件',
    '创建一个自动写入日志的插件',
    '创建插件，不要保存为 notes.json',
  ]) {
    const draft = await send(text)
    expect(draft.task).toMatchObject({ status: 'completed', skill: { id: 'plugin.create' } })
  }
  for (const [request, fileName, choice] of [
    ['创建一个插件并保存插件包', 'briefnotes.json', 'deny'],
    ['帮我创建一个提取会议记录的插件，保存为 notes.json', 'notes.json', 'deny'],
    ['创建一个把结果保存为 log.json 的插件，保存为 notes.json', 'notes.json', 'once'],
  ] as const) {
    const pending = await send(request)
    expect(pending.task).toMatchObject({
      status: 'waiting_permission',
      skill: { id: 'plugin.create' },
      permission: {
        toolId: 'files.write',
        relativePath: fileName,
        onceOnly: true,
        writePreview: { mode: 'create' },
      },
    })
    const card = pending.task!.permission!
    const source = card.writePreview!.after
    expect(await checkPackage(JSON.parse(source), 'desktop')).toMatchObject({ compatible: true })
    expect(writes()).toHaveLength(0)
    await r.commands.decide(scope, {
      requestId: card.requestId,
      revision: card.revision,
      actionId: randomUUID(),
      choice,
      ...(choice === 'once' && { writeDigest: card.writeDigest! }),
    })
    await r.idle()
    if (choice === 'deny') expect(writes()).toHaveLength(0)
    else {
      expect(writes()).toMatchObject([{ relativePath: 'notes.json', write: { mode: 'create', text: source } }])
      const saved = await r.queries.snapshot(scope)
      expect(saved.task?.status).toBe('completed')
      expect(saved.messages.at(-1)?.content).toContain('notes.json')
    }
  }
})

test('自定义步数上限内直接继承目录授权，继续汇总复用回执且不再次写入', async () => {
  writable = metadata = scoped = direct = true
  await pairReady()
  const scope = await projectScope()
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    if (messages.at(-1)?.role === 'tool') return { kind: 'finish', text: '写入完成' }
    return {
      kind: 'call',
      providerCallId: randomUUID(),
      toolId: 'files.write',
      params: { mode: 'create', relativePath: '记录.md', content: '示例' },
    }
  })
  await r.commands.submit(scope, randomUUID(), '帮我新建一份记录', undefined, 1, undefined, undefined, { stepLimit: 1 })
  await r.idle()
  const first = (await r.queries.snapshot(scope)).task!
  expect(first.permission).toBeUndefined()
  expect(
    (await db.sql().query("SELECT event FROM audit_security WHERE event='permission.directory'")).rows,
  ).toHaveLength(1)
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(1)
  const paused = (await r.queries.snapshot(scope)).task!
  expect(paused.status).toBe('waiting_input')
  const options = { continueId: paused.stepBudget!.continueId!, stepLimit: 1 }
  await expect(
    r.commands.submit(scope, randomUUID(), '/continue', undefined, 0, undefined, undefined, options),
  ).rejects.toThrow('DIRECTORY_CHANGED')
  await r.commands.submit(scope, randomUUID(), '/continue', undefined, 1, undefined, undefined, options)
  await r.idle()
  const done = await r.queries.snapshot(scope)
  expect(done.task).toMatchObject({ status: 'completed', taskId: first.taskId })
  expect(done.messages.at(-1)?.content).toBe('写入完成')
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(1)
})

test('用户明确要求预览时单次确认，拒绝、刷新、重放和越界均不额外写入', async () => {
  writable = metadata = scoped = direct = true
  await pairReady()
  const scope = await projectScope()
  let relativePath = '记录.md'
  const content = '待确认的内部内容\n'
  const offers: string[][] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    offers.push((args[2] ?? []).map((t) => t.id))
    if (messages.at(-1)?.role === 'tool') return { kind: 'finish', text: '完成' }
    return {
      kind: 'call',
      providerCallId: randomUUID(),
      toolId: 'files.write',
      params: { mode: 'create', relativePath, content },
    }
  })
  const submit = async (text = '写入前先确认，帮我新建一份记录') => {
    await r.commands.submit(scope, randomUUID(), text, undefined, 1)
    await r.idle()
    return (await r.queries.snapshot(scope)).task?.permission
  }
  const writes = () => frames.filter((f) => f.type === 'write')
  expect(await submit()).toMatchObject({
    toolId: 'files.write',
    onceOnly: true,
    relativePath,
    writePreview: { mode: 'create', before: null, after: content },
  })
  const card = (await r.queries.snapshot(scope)).task!.permission!
  expect(card.resource).toContain('进度')
  const plans = await db
    .sql()
    .query("SELECT spec FROM task_reads WHERE conversation_id=$1 AND state='ready'", [scope.conversationId])
  expect(JSON.stringify(plans.rows)).not.toContain('待确认的内部内容')
  expect(
    JSON.stringify(
      (await db.sql().query('SELECT permission FROM agent_queue WHERE conversation_id=$1', [scope.conversationId]))
        .rows,
    ),
  ).not.toContain('待确认的内部内容')
  expect(offers.at(-1)).toContain('files.write')
  const action = { requestId: card.requestId, revision: card.revision, actionId: randomUUID() }
  await expect(r.commands.decide(scope, { ...action, choice: 'always' })).rejects.toThrow('INVALID_MESSAGE')
  await r.commands.decide(scope, { ...action, choice: 'deny' })
  await r.idle()
  expect(writes()).toHaveLength(0)
  const next = (await submit())!
  expect(next.requestId).not.toBe(card.requestId)
  const legacy = { choice: 'once' as const, requestId: next.requestId, revision: next.revision, actionId: randomUUID() }
  await expect(r.commands.decide(scope, legacy)).rejects.toThrow('INVALID_MESSAGE')
  await expect(r.commands.decide(scope, { ...legacy, writeDigest: '0'.repeat(64) })).rejects.toThrow('INVALID_MESSAGE')
  const approve = { ...legacy, writeDigest: next.writeDigest! }
  await r.commands.decide(scope, approve)
  await r.idle()
  await r.commands.decide(scope, approve)
  await r.idle()
  expect(writes()).toHaveLength(1)
  expect(writes()[0]).toMatchObject({
    tool: 'files.write',
    relativePath,
    write: { mode: 'create', text: content, expected: null },
  })
  const detail = await r.queries.toolCall(scope, next.callId)
  expect(detail).toMatchObject({
    status: 'succeeded',
    policy: { maxRetries: 0 },
    result: { bytes: Buffer.byteLength(content) },
  })
  const snap = await r.queries.snapshot(scope)
  expect(snap.messages.at(-1)?.content).toBe('完成')
  expect(
    JSON.stringify([
      detail,
      snap.events,
      await r.audit.search(scope),
      (await db.sql().query('SELECT spec,result FROM task_reads WHERE conversation_id=$1', [scope.conversationId]))
        .rows,
    ]),
  ).not.toContain('待确认的内部内容')
  relativePath = '../记录.md'
  expect(await submit('只需预览，不执行任何操作')).toBeUndefined()
  expect(offers.at(-1)).not.toContain('files.write')
  expect(await submit()).toBeUndefined()
  expect(await submit('只查看目录，不要写入')).toBeUndefined()
  expect(offers.at(-1)).not.toContain('files.write')
  expect(writes()).toHaveLength(1)
})
test('追加必须先读取本轮的同一份文件，预览绑定旧内容，撤权作废', async () => {
  writable = metadata = scoped = direct = true
  await pairReady()
  const scope = await projectScope()
  let first = true
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    if (!first && messages.at(-1)?.role !== 'tool')
      return { kind: 'call', providerCallId: 'r', toolId: 'files.read', params: { relativePath: 'log.txt' } }
    return {
      kind: 'call',
      providerCallId: 'w',
      toolId: 'files.write',
      params: { mode: 'append', relativePath: 'log.txt', content: '\n完成' },
    }
  })
  const submit = async () => {
    await r.commands.submit(scope, randomUUID(), '写入前先确认，追加一行到 log.txt', undefined, 1)
    await r.idle()
    return (await r.queries.snapshot(scope)).task?.permission
  }
  expect(await submit()).toBeUndefined()
  first = false
  const card = (await submit())!
  expect(card).toMatchObject({ writePreview: { before: defaultText, after: defaultText + '\n完成', mode: 'append' } })
  await r.plugins.change(owner, { id: 'files.read', enabled: false, revision: (await r.plugins.list(owner)).revision })
  await expect(
    r.commands.decide(scope, {
      choice: 'once',
      writeDigest: card.writeDigest!,
      requestId: card.requestId,
      revision: card.revision,
      actionId: randomUUID(),
    }),
  ).rejects.toThrow()
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(0)
})

test('查找并写入交由模型连续操作，开启审批时写入只授权一次，回执校验失败不重试', async () => {
  writable = metadata = scoped = direct = true
  await pairReady()
  await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const scope = await projectScope()
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    return {
      kind: 'call',
      toolId: 'files.write',
      providerCallId: 'w1',
      params: { relativePath: 'summary.md', mode: 'create', content: '摘要' },
    }
  })
  corruptReceipt = true
  await r.commands.submit(scope, randomUUID(), '查找包含退款的文件，并将摘要写入 summary.md', undefined, 1)
  await r.idle()
  const snap = await r.queries.snapshot(scope)
  expect(snap.task?.permission).toBeUndefined()
  const callId = String(frames.find((f) => f.type === 'write')!.callId)
  const detail = await r.queries.toolCall(scope, callId)
  expect(detail.code).toBe('WRITE_UNCERTAIN')
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(1)
  expect(frames.filter((f) => f.type === 'policy').at(-1)?.grants).toEqual([
    expect.objectContaining({ choice: 'once', toolId: 'files.write', callId }),
  ])
})

test('多目录为空时浏览返回可用于新建的来源前缀，派发后停止明确提示核对且不重发', async () => {
  scoped = direct = multi = metadata = writable = true
  await pair(true)
  const id = await r.devices.selectDirectory(owner, {
    confirm: true,
    version: 0,
    revision: (await state()).revision,
    forConversation: true,
    directory: { rootId: root.id, path: '甲', identity },
    additional: [{ rootId: secondRoot.id, path: '乙', identity }],
  })
  const scope = { ...owner, conversationId: id }
  const relativePath = '其它资料/乙/说明.md'
  let page
  const prompts: string[] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    prompts.push(
      messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n'),
    )
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    const last = messages.at(-1)
    if (last?.role !== 'tool') return { kind: 'call', providerCallId: 'list', toolId: 'files.list', params: {} }
    page = JSON.parse(last.content)
    return {
      kind: 'call',
      providerCallId: 'w',
      toolId: 'files.write',
      params: { relativePath, mode: 'create', content: '新文档' },
    }
  })
  await r.commands.submit(scope, randomUUID(), '写入前先确认，浏览目录并在乙中新建说明文档', undefined, 1)
  await r.idle()
  expect(prompts.length).toBeGreaterThan(1)
  for (const prompt of prompts) expect(prompt).toContain(JSON.stringify({ directories: ['周报/甲', '其它资料/乙'] }))
  expect(page).toEqual({ files: [], truncated: false, prefixes: ['周报/甲/', '其它资料/乙/'] })
  const card = (await r.queries.snapshot(scope)).task!.permission!
  expect(card.resource).toContain(relativePath)
  hold = true
  await r.commands.decide(scope, {
    choice: 'once',
    writeDigest: card.writeDigest!,
    requestId: card.requestId,
    revision: card.revision,
    actionId: randomUUID(),
  })
  await expect.poll(() => frames.some((f) => f.type === 'write')).toBe(true)
  await r.commands.submit(scope, randomUUID(), '/stop')
  await r.idle()
  expect(await r.queries.toolCall(scope, card.callId)).toMatchObject({ code: 'WRITE_UNCERTAIN' })
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(1)
})
test('失效预览不阻塞打开会话，不能确认但可以拒绝', async () => {
  scoped = direct = metadata = writable = true
  await pairReady()
  const scope = await projectScope()
  await r.commands.submit(scope, randomUUID(), '写入前先确认，新建文件 test.md：一行文字', undefined, 1)
  await r.idle()
  const card = (await r.queries.snapshot(scope)).task!.permission!
  expect(card.writePreview).toBeTruthy()
  await db
    .sql()
    .query("UPDATE task_reads SET spec=jsonb_set(spec,'{writePlan,sealed}','\"invalid\"') WHERE call_id=$1", [
      card.callId,
    ])
  expect((await r.queries.snapshot(scope)).task?.permission?.writePreview).toBeUndefined()
  const action = { requestId: card.requestId, revision: card.revision, actionId: randomUUID() }
  await expect(
    r.commands.decide(scope, { choice: 'once', writeDigest: card.writeDigest!, ...action }),
  ).rejects.toThrow()
  await r.commands.decide(scope, { choice: 'deny', ...action })
  await r.idle()
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(0)
})
test('离线写入确认过期后重新连接也不能派发', async () => {
  scoped = direct = metadata = writable = true
  await pairReady()
  const scope = await projectScope()
  await r.commands.submit(scope, randomUUID(), '写入前先确认，新建文件 日记.md：测试', undefined, 1)
  await r.idle()
  const card = (await r.queries.snapshot(scope)).task!.permission!
  socket.terminate()
  await expect.poll(async () => (await state()).device?.online).toBe(false)
  await r.commands.decide(scope, {
    choice: 'once',
    writeDigest: card.writeDigest!,
    requestId: card.requestId,
    revision: card.revision,
    actionId: randomUUID(),
  })
  await r.idle()
  expect((await r.queries.snapshot(scope)).task?.status).toBe('waiting_device')
  await connect()
  await expect.poll(async () => (await state()).device?.online).toBe(true)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(card.expiresAt + 100)
  try {
    await r.commands.submit(scope, randomUUID(), '/retry', undefined, 1)
    await r.idle()
  } finally {
    clock.mockRestore()
  }
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(0)
  expect(await r.queries.toolCall(scope, card.callId)).toMatchObject({ code: 'PERMISSION_EXPIRED' })
})
test('仅向模型提供摘录时阻止替换全文，追加仍保留完整原文', async () => {
  scoped = direct = metadata = writable = true
  await pairReady()
  fileText = '甲'.repeat(30000) + '不可丢失的后半段'
  const scope = await projectScope()
  let mode = 'replace'
  let excerpt = false
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    const last = messages.at(-1)
    const relativePath = '记录.md'
    if (last?.role !== 'tool')
      return { kind: 'call', providerCallId: 'r', toolId: 'files.read', params: { relativePath } }
    if (last.params.relativePath === relativePath)
      return { kind: 'call', providerCallId: 'r2', toolId: 'files.read', params: { relativePath: '参考.md' } }
    excerpt = JSON.parse(last.content).excerpt
    return { kind: 'call', providerCallId: 'w', toolId: 'files.write', params: { mode, relativePath, content: '补充' } }
  })
  await r.commands.submit(scope, randomUUID(), '请修改记录文档', undefined, 1)
  await r.idle()
  expect(excerpt).toBe(true)
  const snapshot = await r.queries.snapshot(scope)
  expect(snapshot.task?.permission?.toolId).toBeUndefined()
  expect(snapshot.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('WRITE_NEEDS_FULL_TEXT')
  mode = 'append'
  await r.commands.submit(scope, randomUUID(), '写入前先确认，请追加到记录文档', undefined, 1)
  await r.idle()
  const card = (await r.queries.snapshot(scope)).task?.permission
  expect(card?.writePreview?.after).toBe(fileText + '补充')
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(0)
})

test.each([false, true])(
  '技能脚本只接收本轮所选文本副本，写入直接继承会话目录，不能跨轮复用文件（工具审批 %s）',
  async (enabled) => {
    const source = 'function run(){return {size:files["项目.txt"].length, count:Object.keys(files).length}}'
    skill = parseCodex({
      kind: 'codex-skill',
      files: [
        { path: 'SKILL.md', text: '---\nname: measure\ndescription: 统计文本长度\n---\n读取文本、计算长度并保存' },
      ],
      scripts: ['scripts/count.js'],
      sources: [{ path: 'scripts/count.js', text: source }],
    }).plugin
    writable = metadata = scoped = direct = true
    await pairReady()
    if (enabled) await r.devices.change(owner, { kind: 'permissions', enabled, revision: (await state()).revision })
    await expect.poll(async () => (await state()).device?.online).toBe(true)
    const scope = await projectScope()
    const path = '项目.txt'
    const text = '新内容'.repeat(3000)
    fileText = text
    const offered: string[] = []
    const results: string[] = []
    let skipRead = false
    vi.spyOn(demoProvider, 'request').mockImplementation(async (_purpose, messages, _max, _signal, tools) => {
      const script = tools!.find((t) => t.id.includes('.script_'))!
      offered.push(JSON.stringify(script.inputSchema))
      const count = messages.filter((m) => m.role === 'tool').length
      const call = { kind: 'call' as const, providerCallId: randomUUID() }
      if (!count && !skipRead) return { ...call, toolId: 'files.read', params: { relativePath: path } }
      if (count <= 1) return { ...call, toolId: script.id, params: { files: [path] } }
      if (count === 2) {
        results.push(messages.at(-1)!.content)
        return {
          ...call,
          toolId: 'files.write',
          params: { mode: 'create', relativePath: '统计.txt', content: '长度 ' + JSON.parse(results[0]!).size },
        }
      }
      return { kind: 'finish', text: '完成' }
    })
    const start = async () => {
      await r.commands.submit(scope, randomUUID(), '$measure 请统计并新建文件', undefined, 1)
      await r.idle()
      return (await r.queries.snapshot(scope)).task?.permission
    }
    const approve = async (card: import('@aria/contracts').PermissionCard) => {
      await r.commands.decide(scope, {
        choice: 'once',
        actionId: randomUUID(),
        revision: card.revision,
        requestId: card.requestId,
        ...(card.writeDigest ? { writeDigest: card.writeDigest } : {}),
      })
      await r.idle()
    }
    let script = await start()
    if (enabled) {
      expect(script?.toolId).toBe('files.read')
      expect(reads).toBe(0)
      await approve(script!)
      script = (await r.queries.snapshot(scope)).task?.permission
    }
    expect(script).toMatchObject({
      scriptRequest: true,
      scriptPreview: { source },
      scriptFiles: [path],
      onceOnly: true,
    })
    expect(JSON.stringify(script)).not.toContain('新内容')
    expect(offered[0]).not.toContain('"files"')
    expect(offered[1]).toContain(path)
    fileText = 'changed'
    await approve(script!)
    expect(JSON.parse(results[0]!)).toEqual({ size: text.length, count: 1 })
    expect((await r.queries.snapshot(scope)).task?.permission).toBeUndefined()
    const writes = () => frames.filter((f) => f.type === 'write')
    expect(writes()[0]).toMatchObject({ write: { mode: 'create', text: '长度 ' + text.length } })
    expect(writes()).toHaveLength(1)
    expect(reads).toBe(1)
    skipRead = true
    expect(await start()).toBeUndefined()
    expect((await r.queries.snapshot(scope)).events.some((e) => e.data.code === 'PERMISSION_DENIED')).toBe(true)
    expect(writes()).toHaveLength(1)
    expect(results).toHaveLength(1)
  },
)

test('通用问答等待补充时可授权项目目录，不取消任务或自动读取，下一条消息继续', async () => {
  scoped = metadata = direct = true
  await pairReady()
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose === 'decision' && !args[2]?.length) return { kind: 'ask', text: '请提供项目文件。' }
    return realRequest(purpose, messages, ...args)
  })
  const scope = await ask('获取一下这个项目')
  const before = await r.queries.snapshot(scope)
  expect(before.task).toMatchObject({ mode: 'general', status: 'waiting_input' })
  await r.devices.selectDirectory(
    owner,
    {
      confirm: true,
      version: 0,
      revision: (await state()).revision,
      directory: { rootId: root.id, path: '进度', identity },
    },
    scope.conversationId,
  )
  const waiting = await r.queries.snapshot(scope)
  expect(waiting.task).toEqual(before.task)
  expect(waiting.messages).toEqual(before.messages)
  expect(waiting.fileScope?.state).toBe('selected')
  expect(reads).toBe(0)
  await r.commands.submit(scope, randomUUID(), '分析已授权的项目，给出改进意见', undefined, 1)
  await r.idle()
  expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toContain('index.ts')
})

test.each(['完成', '停止', '部分失败', '拒绝审批'])(
  '直连并发读取四个文件，逆序回执按原顺序交给模型 · %s',
  async (mode) => {
    scoped = metadata = direct = hold = true
    await pairReady()
    if (mode === '拒绝审批') {
      await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await state()).revision })
      await expect.poll(async () => (await state()).device?.online).toBe(true)
    }
    const scope = await projectScope()
    const names = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md']
    let decisions = 0
    const seen: string[] = []
    vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
      if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
      const provider = openAIProvider('test', 'deepseek-flash', async (_, init) => {
        const body = JSON.parse(String(init?.body))
        const name = 'tool_' + ((args[2]?.findIndex((tool) => tool.id === 'files.read') ?? -1) + 1)
        const tool_calls =
          ++decisions === 1
            ? names.map((relativePath, i) => ({
                type: 'function',
                id: 'p' + i,
                function: { name, arguments: JSON.stringify({ relativePath }) },
              }))
            : [{ type: 'function', id: 'done', function: { name: 'aria_finish', arguments: '{"text":"读取完成"}' } }]
        if (decisions === 2) {
          const history = body.messages.slice(-6)
          expect(history[0].tool_calls.map((c: { id: string }) => c.id)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4'])
          for (const m of history.slice(1)) {
            expect(m.tool_call_id).toBe('p' + seen.length)
            seen.push(JSON.parse(m.content).text)
          }
        }
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls } }] })
      })
      return provider.request(purpose, messages, ...args)
    })
    await r.commands.submit(scope, randomUUID(), '请分析这个项目的主要设计', undefined, 1)
    const sent = () => frames.filter((f) => f.type === 'read')
    if (mode === '拒绝审批') {
      await r.idle()
      const card = (await r.queries.snapshot(scope)).task!.permission!
      expect(card.operationId).toBe('files.read')
      await r.commands.decide(scope, {
        choice: 'deny',
        revision: card.revision,
        requestId: card.requestId,
        actionId: randomUUID(),
      })
      await r.idle()
      expect(sent()).toHaveLength(0)
      return
    }
    await expect.poll(() => sent().length, { timeout: 4000 }).toBe(4)
    const reply = (f: Record<string, unknown>) =>
      socket.send(
        JSON.stringify({
          type: 'result',
          callId: f.callId,
          attempt: f.attempt,
          revision: f.revision,
          deviceId: f.deviceId,
          ...(mode === '部分失败' && f.relativePath === 'b.md'
            ? { code: 'FILE_NOT_FOUND' }
            : { code: 'OK', text: '内容' + String(f.relativePath) }),
        }),
      )
    if (mode === '停止') {
      await r.commands.submit(scope, randomUUID(), '/stop')
      sent().forEach(reply)
    } else {
      sent().reverse().forEach(reply)
      if (mode === '完成') {
        await expect.poll(() => sent().length).toBe(5)
        reply(sent()[4]!)
      }
    }
    await r.idle()
    expect(seen).toEqual(mode !== '完成' ? [] : names.map((n) => '内容' + n))
    expect(decisions).toBe(mode !== '完成' ? 1 : 2)
    expect((await db.sql().query("SELECT call_id FROM task_reads WHERE state<>'done'")).rows).toHaveLength(0)
    const snap = await r.queries.snapshot(scope)
    expect(snap.events.filter((e) => e.type === 'tool.call')).toHaveLength(5)
    if (mode === '部分失败') {
      expect(sent()).toHaveLength(4)
      expect(snap.task?.status).toBe('waiting_input')
    }
    if (mode === '完成') expect(snap.messages.at(-1)?.content).toBe('读取完成')
  },
)

test.each(['单条', '整批', '仍请求工具', 'HTTP 400'])('跨轮复用编号和重复文件查询 · %s', async (mode) => {
  writable = mode === 'HTTP 400'
  scoped = metadata = direct = true
  await pairReady()
  const scope = await projectScope()
  let decisions = 0
  const ids: string[] = []
  const offered: string[] = []
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    const provider = openAIProvider('test', 'deepseek-flash', async (_, init) => {
      const body = JSON.parse(String(init?.body))
      const name = 'tool_' + ((args[2]?.findIndex((t) => t.id === 'files.read') ?? -1) + 1)
      const batch = (paths: string[]) =>
        paths.map((relativePath, i) => ({
          type: 'function',
          id: 'p' + i,
          function: { name, arguments: JSON.stringify({ relativePath }) },
        }))
      decisions++
      if (decisions === 3 && mode === 'HTTP 400') return Response.json({}, { status: 400 })
      if (decisions === 4) {
        offered.push(
          ...Object.keys(body).filter((key) => ['tools', 'tool_choice', 'parallel_tool_calls'].includes(key)),
        )
        expect(
          body.messages.every((m: { role: string; tool_calls?: unknown }) => m.role !== 'tool' && !m.tool_calls),
        ).toBe(true)
        ids.push(
          ...JSON.parse(body.messages.at(-2).content.split('\n').at(-1)).results.map((r: { id: string }) => r.id),
        )
        if (mode !== '仍请求工具')
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '已总结' } }] })
      }
      const tool_calls =
        decisions === 1
          ? batch(['a.md', 'b.md'])
          : decisions === 2
            ? batch(['a.md', 'c.md'])
            : decisions === 3
              ? batch(mode === '单条' ? ['a.md'] : ['a.md', 'c.md'])
              : mode === '仍请求工具'
                ? batch(['d.md'])
                : [{ type: 'function', id: 'end', function: { name: 'aria_finish', arguments: '{"text":"已总结"}' } }]
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls } }] })
    })
    return provider.request(purpose, messages, ...args)
  })
  await r.commands.submit(scope, randomUUID(), '帮我分析这个项目的结构', undefined, 1)
  await r.idle()
  const snap = await r.queries.snapshot(scope)
  expect(
    frames
      .filter((f) => f.type === 'read')
      .map((f) => f.relativePath)
      .sort(),
  ).toEqual(['a.md', 'b.md', 'c.md'])
  expect(decisions).toBe(4)
  expect(new Set(ids).size).toBe(3)
  expect(offered).toEqual([])
  if (mode === '仍请求工具') {
    expect(snap.task?.status).toBe('waiting_input')
    expect(snap.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('REPEATED_TOOL_CALL')
  } else expect(snap.messages.at(-1)?.content).toBe('已总结')
})

test('可写 Mac 的 77 份只读回执遭拒后用短文本回答，不执行额外工具', async () => {
  scoped = metadata = direct = writable = true
  fileText = 'abc'.repeat(200)
  await pairReady()
  const scope = await projectScope()
  let decisions = 0
  let recovery: { messages: { role: string; content: string; tool_calls?: unknown }[]; tools?: unknown } | undefined
  vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
    if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
    const provider = openAIProvider('test', 'deepseek-flash', async (_, init) => {
      const body = JSON.parse(String(init?.body))
      decisions++
      if (decisions === 1) {
        const name = 'tool_' + ((args[2]?.findIndex((t) => t.id === 'files.read') ?? -1) + 1)
        const tool_calls = Array.from({ length: 77 }, (_, i) => ({
          type: 'function',
          id: 'read_' + i,
          function: { name, arguments: JSON.stringify({ relativePath: i + '.md' }) },
        }))
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls } }] })
      }
      if (decisions <= 4) return Response.json({ error: { code: 'MODEL_TOOL_HISTORY' } }, { status: 400 })
      recovery = body
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '已完成项目分析' } }] })
    })
    return provider.request(purpose, messages, ...args)
  })
  await r.commands.submit(scope, randomUUID(), '帮我分析这个项目的设计思想', undefined, 1)
  await r.idle()
  const failed = await r.queries.snapshot(scope)
  expect(failed.task?.status).toBe('waiting_input')
  expect(failed.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('MODEL_TOOL_HISTORY')
  expect(decisions).toBe(3)
  await r.commands.submit(scope, randomUUID(), '/retry', undefined, 1)
  await r.idle()
  const snap = await r.queries.snapshot(scope)
  expect(decisions).toBe(5)
  expect(frames.filter((f) => f.type === 'read')).toHaveLength(77)
  expect(frames.filter((f) => f.type === 'write')).toHaveLength(0)
  expect(recovery?.tools).toBeUndefined()
  expect(recovery?.messages.every((m) => m.role !== 'tool' && !m.tool_calls)).toBe(true)
  const records = JSON.parse(recovery!.messages.at(-2)!.content.split('\n').at(-1)!).results
  expect(records).toHaveLength(77)
  expect(records[76]).toMatchObject({ params: { relativePath: '76.md' }, result: { excerpt: true } })
  expect(records[76].result.text.length).toBeLessThanOrEqual(24000 / 77)
  expect(snap.messages.at(-1)?.content).toContain('已完成项目分析')
  expect(snap.messages.at(-1)?.content).toContain('摘录')
}, 60000)

test.each(['create', 'append', 'replace', 'deny', 'excerpt'])(
  '文件查询恢复后继承目录授权且不重发 · %s',
  async (scenario) => {
    scoped = metadata = direct = writable = true
    await pairReady()
    const scope = await projectScope()
    const mode = scenario === 'deny' ? 'create' : scenario === 'excerpt' ? 'replace' : scenario
    if (scenario === 'excerpt') fileText = 'x'.repeat(28000)
    const relativePath = 'notes.md'
    let calls = 0
    const offers: string[][] = []
    vi.spyOn(demoProvider, 'request').mockImplementation(async (purpose, messages, ...args) => {
      if (purpose !== 'decision') return realRequest(purpose, messages, ...args)
      const provider = openAIProvider('test', 'deepseek-flash', async (_, init) => {
        const body = JSON.parse(String(init?.body))
        const tools = (args[2] ?? []).map((t) => t.id)
        offers.push(tools)
        calls++
        if (calls > 3 || (calls === 2 && scenario !== 'append')) return Response.json({}, { status: 400 })
        const write = calls === 3
        const name = 'tool_' + (tools.indexOf(write ? 'files.write' : 'files.read') + 1)
        const params = write
          ? { relativePath, mode, content: '新增内容' }
          : { relativePath: mode === 'create' ? 'source.md' : relativePath }
        if (write) expect(body.messages.some((m: { role: string }) => m.role === 'tool')).toBe(false)
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [{ type: 'function', id: 'same', function: { name, arguments: JSON.stringify(params) } }],
              },
            },
          ],
        })
      })
      return provider.request(purpose, messages, ...args)
    })
    const text =
      mode === 'create'
        ? '读取 source.md 并将结果保存为 notes.md'
        : mode === 'append'
          ? '追加一行到 notes.md'
          : '修改 notes.md 的内容'
    await r.commands.submit(scope, randomUUID(), scenario === 'deny' ? '写入前先确认，' + text : text, undefined, 1)
    await r.idle()
    const snap = await r.queries.snapshot(scope)
    const writes = () => frames.filter((f) => f.type === 'write')
    expect(offers[2]).toEqual(['files.read', 'files.write'])
    if (scenario === 'excerpt') {
      expect(snap.events.findLast((e) => e.type === 'step.failed')?.data.reason).toBe('WRITE_NEEDS_FULL_TEXT')
      expect(writes()).toHaveLength(0)
      return
    }
    if (scenario === 'deny') {
      const card = snap.task!.permission!
      await r.commands.decide(scope, {
        choice: 'deny',
        revision: card.revision,
        requestId: card.requestId,
        actionId: randomUUID(),
      })
      await r.idle()
    } else {
      expect(snap.events.some((e) => e.type === 'permission.requested')).toBe(false)
      expect(writes()[0]).toMatchObject({
        write: { mode, text: mode === 'append' ? defaultText + '新增内容' : '新增内容' },
      })
    }
    expect(writes()).toHaveLength(scenario === 'deny' ? 0 : 1)
    if (scenario !== 'deny') {
      expect(calls).toBe(4)
      expect((await r.queries.snapshot(scope)).messages.at(-1)?.content).toContain('notes.md')
    }
  },
)
