import { draftFixture } from '../draft-fixture.js'
import { expect, test, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import { randomUUID, randomBytes, createHmac } from 'node:crypto'
import { openHost } from '../host.js'
import { CodexDelivery } from './codex.js'
import { HandoffStore } from './store.js'
import type { ChatSnapshot, CodexSnapshot, HandoffPreview, HandoffStatus, ModelChoice } from '@aria/contracts'

const peer = `#!/usr/bin/env node
const fs=require('node:fs')
if(process.argv[2]==='--version'){console.log('codex-cli 0.95.1');process.exit(0)}
if(process.argv.includes('generate-json-schema')){
 const dir=process.argv.at(-1)+'/v2';fs.mkdirSync(dir,{recursive:true})
 fs.writeFileSync(dir+'/TurnStartParams.json',JSON.stringify({properties:{clientUserMessageId:{type:'string'},additionalContext:{additionalProperties:{$ref:'#/definitions/AdditionalContextEntry'}}},definitions:{AdditionalContextEntry:{properties:{kind:{$ref:'#/definitions/AdditionalContextKind'},name:{type:'string'},value:{type:'string'}}},AdditionalContextKind:{enum:['untrusted','application']}}}));process.exit(0)
}
if(process.argv[2]!=='app-server')process.exit(1)
const send=o=>console.log(JSON.stringify(o))
require('node:readline').createInterface({input:process.stdin}).on('line',raw=>{
 const {method,id,params:p}=JSON.parse(raw)
 fs.appendFileSync(process.env.HOME+'/calls',raw+'\\n')
 const reply=result=>send({id,result})
 switch(method){
 case 'initialize':return reply({})
 case 'initialized':return
 case 'config/read':return reply({config:{model:'sample',model_provider:'test',model_providers:{test:{base_url:fs.readFileSync(process.env.HOME+'/url','utf8'),wire_api:'responses'}}}})
 case 'model/list':return reply({data:[{model:'sample',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]}]})
 case 'thread/start':case 'thread/resume':return reply({thread:{id:'thread'},cwd:process.cwd(),model:p.model,modelProvider:p.modelProvider||'test',approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',sandbox:{type:p.sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:false,writableRoots:[]}})
 case 'turn/start':{
 const turnId='t'+id, threadId='thread'
 if(p.input[0].text==='drop')process.exit(1)
 reply({turn:{id:turnId}})
 const fire=(method,vals)=>send({method,params:{threadId,turnId,...vals}})
 fire('turn/started',{turn:{id:turnId}})
 if(p.input[0].text==='模拟失败')return fire('turn/completed',{turn:{id:turnId,status:'failed'}})
 fire('item/completed',{item:{type:'agentMessage',id:'a',phase:'final_answer',text:'完成'}})
 fire('turn/completed',{turn:{id:turnId,status:'completed'}})
 return}
 default:reply({})
 }
})
`
async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-transfer-codex-')))
  const binary = join(home, 'peer.cjs'),
    data = join(home, 'data'),
    codexHome = join(home, 'native')
  await mkdir(data)
  await mkdir(codexHome)
  await writeFile(binary, peer, { mode: 0o700 })
  await writeFile(join(home, 'url'), 'https://example.org/v1')
  const seed = randomBytes(32)
  const open = () => openHost(data, '../../plugins', '1'.repeat(64), seed, { home, binary, codexHome })
  let host = await open()
  const source = randomUUID()
  const snapshot: ChatSnapshot = {
    messages: [{ seq: 1, role: 'user', time: '', content: '整理季度报告' }],
    events: [],
    lastEventSeq: 0,
    task: null,
  }
  const stub = () => vi.spyOn(host.runtime.queries, 'snapshot').mockResolvedValue(snapshot)
  stub()
  const request = <T = CodexSnapshot>(url: string, body?: unknown) =>
    host.request({ assistant: 'main', url, method: body ? 'POST' : 'GET', body }) as Promise<T>
  const start = async (engine: 'direct' | 'codex', conversationId: string, to: ModelChoice) => {
    const proposal = { from: { engine, conversationId }, to, strategy: 'summary' }
    const preview = await request<HandoffPreview>('handoff/preview', proposal)
    const input = { ...proposal, revision: preview.revision, confirm: true, actionId: randomUUID() }
    const status = await request<HandoffStatus>('handoff/start', input)
    expect(status).toMatchObject({ status: 'departed', awaitingMessage: true, to: { engine: 'codex' } })
    expect(await request('handoff/start', input)).toEqual(status)
    return { id: status.to!.conversationId, status, preview }
  }
  const poll = (id: string) => request('agent/poll', { id, revision: -1 })
  const send = async (id: string, text: string, extra = {}) => {
    const body = { id, text, revision: (await poll(id)).revision, messageId: randomUUID(), ...extra }
    await request('agent/send', body)
    await request('agent/send', body)
    await vi.waitFor(
      async () => expect((await poll(id)).status).toBe(['drop', '模拟失败'].includes(text) ? 'failed' : 'completed'),
      {
        timeout: 8000,
      },
    )
  }
  const calls = async () =>
    (await readFile(join(home, 'calls'), 'utf8'))
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  return {
    home,
    source,
    request,
    start,
    poll,
    send,
    snapshot,
    calls,
    retire: async (id: string, offline = true) => {
      await host.close()
      const db = new Database(await createPgliteDriver(join(data, 'postgres')))
      try {
        const key = (scope: string) => createHmac('sha256', seed).update(scope).digest()
        const store = new HandoffStore(db, key('handoffs'))
        const row = await store.find('main', 'target_key', 'codex:' + id)
        if (row) {
          row.input.to = retired
          await store.save(row)
        }
        const result = await db
          .sql()
          .query<{ payload: Record<string, unknown> }>('SELECT payload FROM desktop_codex WHERE id=$1', [id])
        const state = JSON.parse(unprotect(key('codex-sessions'), 'main:' + id, result.rows[0]!.payload))
        state.settings.gateway = {
          id: retired.binding,
          name: '旧配置',
          model: 'sample',
          baseUrl: 'https://retired.invalid',
          format: 'openai-responses',
          effort: 'low',
        }
        await db
          .sql()
          .query('UPDATE desktop_codex SET payload=$1 WHERE id=$2', [
            JSON.stringify(protect(key('codex-sessions'), 'main:' + id, JSON.stringify(state))),
            id,
          ])
      } finally {
        await db.close()
      }
      host = offline ? await openHost(data, '../../plugins', '1'.repeat(64), seed, null) : await open()
      stub()
    },
    restart: async (offline = false) => {
      await host.close()
      host = offline ? await openHost(data, '../../plugins', '1'.repeat(64), seed, null) : await open()
      stub()
    },
    close: async () => {
      await host.close()
      await rm(home, { recursive: true, force: true })
    },
  }
}
const retired = { providerId: 'gateway:local:retired', binding: 'retired', model: 'sample' }
const local = { providerId: 'codex:local', model: 'sample' }
test('直连交给较早的 CLI，首发前可重启，双向关联和首轮上下文独立', async () => {
  const f = await setup()
  try {
    const a = await f.start('direct', f.source, local)
    expect((await f.calls()).some((c) => ['thread/start', 'turn/start'].includes(c.method))).toBe(false)
    await f.restart()
    expect(await f.request('agent/list')).toMatchObject({ items: [{ id: a.id, status: 'idle' }] })
    const target = await f.poll(a.id)
    expect(a.preview.scope?.target).toBe('codex-read-only')
    expect(target).toMatchObject({
      scratch: true,
      profile: 'local',
      settings: { model: 'sample', disabled: [], permissions: 'read-only' },
    })
    expect(JSON.stringify(target)).not.toContain('整理季度报告')
    await expect(f.request('agent/discard', { id: a.id })).rejects.toThrow()
    for (const route of ['actions', 'permission', 'messages', 'model', 'directory', 'history'])
      await expect(f.request('conversations/' + f.source + '/' + route, {})).rejects.toThrow('HANDOFF_LOCKED')
    await writeFile(join(f.home, 'url'), 'https://else.invalid')
    await expect(f.send(a.id, '不应发出')).rejects.toThrow('STALE_REVISION')
    await writeFile(join(f.home, 'url'), 'https://example.org/v1')
    await f.send(a.id, '接着写')
    await f.send(a.id, '再来一次')
    const turns = (await f.calls()).filter((c) => c.method === 'turn/start')
    expect(turns).toHaveLength(2)
    expect(turns[0].params.additionalContext.aria_handoff).toEqual({
      kind: 'untrusted',
      name: 'aria_handoff',
      value: a.preview.text,
    })
    expect(JSON.stringify(turns[0].params.input)).not.toContain('季度报告')
    expect(turns[1].params.additionalContext.aria_handoff).toBeUndefined()
    const access = {
      from: { engine: 'codex', conversationId: a.id },
      strategy: 'summary',
      to: { providerId: 'codex:aria', model: '' },
    }
    await expect(f.request('handoff/preview', { ...access, to: local })).rejects.toThrow('HANDOFF_RECIPIENT')
    await f.restart(true)
    expect((await f.poll(a.id)).entries.some((e) => e.text === '接着写')).toBe(true)
    await expect(f.request('handoff/preview', access)).rejects.toThrow('CODEX_MISSING')
    await f.restart()
    expect((await f.calls()).filter((c) => c.method === 'thread/resume')).toHaveLength(0)
    const b = await f.start('codex', a.id, { providerId: 'codex:aria', model: '' })
    expect((await f.poll(a.id)).handoffs).toHaveLength(2)
    expect((await f.poll(b.id)).path).not.toBe(target.path)
    expect((await f.poll(b.id)).profile).toBe('aria')
    await f.request('agent/remove', { id: a.id, confirm: true, revision: (await f.poll(a.id)).revision })
    const orphan = (await f.poll(b.id)).handoffs![0]!
    expect(orphan.from).toBeUndefined()
    expect(orphan.awaitingMessage).toBeFalsy()
    expect(await f.request('handoff/status?id=' + a.status.handoffId)).toMatchObject({ targetRemoved: true })
    await f.send(b.id, '新消息')
    expect(
      (await f.calls()).filter((c) => c.method === 'turn/start').at(-1).params.additionalContext.aria_handoff,
    ).toBeUndefined()
  } finally {
    await f.close()
  }
}, 45000)
test('首轮派发后断线不重放，不能凭消息重试泄露摘要', async () => {
  const f = await setup()
  try {
    const a = await f.start('direct', f.source, local)
    await f.send(a.id, 'drop')
    await f.restart()
    expect((await f.poll(a.id)).handoffs![0]!.delivery).toBe('unknown')
    await expect(f.send(a.id, '再试')).rejects.toThrow('HANDOFF_LOCKED')
    expect((await f.calls()).filter((c) => c.method === 'turn/start')).toHaveLength(1)
  } finally {
    await f.close()
  }
}, 30000)
test('交接首轮保留显式引用、跳过自动记忆，过期引用不消费摘要，次轮恢复原策略', async () => {
  const f = await setup()
  try {
    const { policy } = await f.request<{ policy: { version: string } }>('personal/automatic', {
      enabled: true,
      version: null,
    })
    const [item] = await f.request<{ id: string; version: string }[]>('personal', {
      action: 'save',
      entry: { kind: 'profile', text: '仅本次个人资料', pinned: false },
    })
    const ref = { id: item!.id, version: item!.version }
    const { id, preview } = await f.start('direct', f.source, local)
    await expect(f.send(id, '我习惯先看结论', { personal: [{ ...ref, version: randomUUID() }] })).rejects.toThrow(
      'PERSONAL_CHANGED',
    )
    expect((await f.poll(id)).handoffs?.[0]?.awaitingMessage).toBe(true)
    expect((await f.calls()).some((c) => c.method === 'turn/start')).toBe(false)

    await f.send(id, '我习惯先看结论', { personal: { automatic: policy.version, items: [ref] } })
    await f.send(id, '我喜欢简短回复', { personal: { automatic: policy.version, items: [] } })
    const turns = (await f.calls()).filter((c) => c.method === 'turn/start').map((c) => c.params)
    expect(turns).toHaveLength(2)
    const [first, second] = turns
    expect(first.additionalContext.aria_handoff.value).toBe(preview.text)
    expect(first.additionalContext.aria_reference).toMatchObject({
      kind: 'untrusted',
      value: expect.stringContaining('仅本次个人资料'),
    })
    expect(first.additionalContext.aria_mode.value).not.toContain('<!--aria-')
    expect(JSON.stringify(first.input)).not.toContain('整理季度报告')
    expect(JSON.stringify(first.input)).not.toContain('仅本次个人资料')
    expect(second.additionalContext.aria_mode.value).toContain('<!--aria-')
    expect(second.additionalContext.aria_handoff).toBeUndefined()
    expect(second.additionalContext.aria_reference).toBeUndefined()
    const state = await f.request<{ policy: { version: string }; items: unknown[] }>('personal/state')
    expect(state.policy.version).toBe(policy.version)
    expect(state.items).toHaveLength(1)
  } finally {
    await f.close()
  }
}, 30000)

test('直连来源只预览已完成的回合，暂停、审批、接收方能力和排队均由宿主复核', async () => {
  const f = await setup()
  try {
    const proposal = { from: { engine: 'direct', conversationId: f.source }, to: local, strategy: 'summary' }
    const preview = () => f.request<HandoffPreview>('handoff/preview', proposal)
    await expect(f.request('agent/create', { workspace: 'scratch', id: randomUUID() })).rejects.toThrow(
      'INVALID_MESSAGE',
    )
    const task = { taskId: randomUUID(), mode: 'general' as const, skill: null, retryAvailable: false }
    for (const status of ['waiting_device', 'reconciling', 'waiting_confirmation', 'waiting_permission'] as const) {
      f.snapshot.task = { ...task, status }
      await expect(preview()).rejects.toThrow('HANDOFF_BLOCKED')
    }
    f.snapshot.task = { ...task, status: 'waiting_input', stepBudget: { limit: 3, used: 3, continueId: randomUUID() } }
    const first = await preview()
    expect(first.stepLimit).toBe(true)
    expect(JSON.stringify(first)).not.toContain(f.snapshot.task.stepBudget!.continueId!)
    f.snapshot.task = { ...task, status: 'running' }
    f.snapshot.messages = [
      ...f.snapshot.messages,
      { role: 'assistant', seq: 2, time: '', content: '报告整理进度' },
      { role: 'user', seq: 3, time: '', content: '当前未结束的请求' },
    ]
    const p = await preview()
    expect(p.running).toBe(true)
    expect(p.text).toContain('Aria · 报告整理进度')
    expect(p.text).not.toContain('当前未结束的请求')
    const pending = await f.request<HandoffStatus>('handoff/start', {
      ...proposal,
      actionId: randomUUID(),
      revision: p.revision,
      confirm: true,
    })
    expect(pending.status).toBe('pending')
    await expect(f.request('conversations/' + f.source + '/messages', { text: '/continue' })).rejects.toThrow(
      'HANDOFF_LOCKED',
    )
    expect(await f.request('handoff/cancel', { handoffId: pending.handoffId })).toMatchObject({ status: 'cancelled' })
    f.snapshot.task = { ...task, status: 'completed' }
    await writeFile(join(f.home, 'peer.cjs'), peer.replace("['untrusted','application']", "['application']"))
    await expect(preview()).rejects.toThrow('HANDOFF_CAPABILITY')
    expect(await f.request('agent/list')).toMatchObject({ items: [] })
  } finally {
    await f.close()
  }
}, 30000)

test('禁止新增网关和使用旧授权首发，删除空目标后来源仍只读，可重新确认交接', async () => {
  const f = await setup()
  try {
    const origin = 'https://example.invalid'
    const profile = {
      name: '工作网关',
      model: 'sample',
      format: 'openai-responses',
      baseUrl: origin + '/v1',
      apiKey: 'old-test-value',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    }
    await f.request('drafts', draftFixture({ profile }))
    const localId = randomUUID()
    await expect(
      f.request('drafts', {
        localId,
        next: { localId, version: randomUUID(), profile: { ...profile, format: 'codex' } },
      }),
    ).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    const settings = { model: 'sample', effort: '', disabled: [], gateway: { id: 'retired' } }
    for (const action of ['create', 'configure', 'recover'])
      await expect(f.request('agent/' + action, { settings })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    expect(await f.request('agent/models', { profile: 'local' })).not.toHaveProperty('gateways')
    await expect(f.start('direct', f.source, retired)).rejects.toThrow('HANDOFF_RECIPIENT')
    const a = await f.start('direct', f.source, local)
    await expect(f.send(a.id, '不要发送', { gatewayOrigin: origin })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    expect((await f.poll(a.id)).handoffs![0]!.delivery).toBe('ready')
    await f.request('agent/remove', { id: a.id, confirm: true, revision: (await f.poll(a.id)).revision })
    await f.restart()
    expect(await f.request('handoff/status?id=' + a.status.handoffId)).toMatchObject({ targetRemoved: true })
    expect(await f.request('agent/list')).toMatchObject({ items: [] })
    await expect(f.request('conversations/' + f.source + '/messages', { text: '继续' })).rejects.toThrow(
      'HANDOFF_LOCKED',
    )
    const b = await f.start('direct', f.source, local)
    expect(b.id).not.toBe(a.id)
    expect((await f.calls()).some((c) => ['thread/start', 'turn/start'].includes(c.method))).toBe(false)
  } finally {
    await f.close()
  }
}, 30000)

test('首发已绑定时重启，只认同线程同消息的启动回执，不自动补发', async () => {
  const f = await setup()
  // Simulate a host that persisted the binding but did not reconcile either turn.
  const observation = vi.spyOn(CodexDelivery.prototype, 'observe').mockResolvedValue()
  try {
    const completed = await f.start('direct', f.source, local)
    const uncertain = await f.start('direct', randomUUID(), local)
    await f.send(completed.id, '继续')
    await f.send(uncertain.id, 'drop')
    for (const { id } of [completed, uncertain]) expect((await f.poll(id)).handoffs?.[0]?.delivery).toBe('bound')
    observation.mockRestore()
    await f.restart(true)
    expect((await f.poll(completed.id)).handoffs?.[0]?.delivery).toBe('sent')
    expect((await f.poll(uncertain.id)).handoffs?.[0]?.delivery).toBe('unknown')
    await f.restart()
    expect((await f.poll(uncertain.id)).handoffs?.[0]?.audit?.map((e) => e.event)).toEqual([
      'departing',
      'ready',
      'bound',
      'deliveryUnknown',
    ])
    expect((await f.poll(completed.id)).handoffs?.[0]?.audit?.map((e) => e.event)).toEqual([
      'departing',
      'ready',
      'bound',
      'sent',
    ])
    await expect(f.send(uncertain.id, '不能重试')).rejects.toThrow('HANDOFF_LOCKED')
    await f.send(completed.id, '下一条')
    const turns = (await f.calls()).filter((c) => c.method === 'turn/start')
    expect(turns).toHaveLength(3)
    expect(turns[2].params.additionalContext.aria_handoff).toBeUndefined()
  } finally {
    observation.mockRestore()
    await f.close()
  }
}, 45000)

test('首发前改选 Codex 接收方，过期确认和旧窗口发送均被拦截，摘要只交给最后确认的模型', async () => {
  const f = await setup()
  try {
    const a = await f.start('direct', f.source, local)
    const target = await f.poll(a.id)
    const proposal = {
      from: a.status.to,
      retarget: a.status.handoffId,
      to: { providerId: 'codex:aria', model: 'sample', effort: 'low' },
      strategy: 'summary',
    }
    const prepare = async () => {
      const preview = await f.request<HandoffPreview>('handoff/preview', proposal)
      expect(preview.text).toEqual(a.preview.text)
      return { ...proposal, actionId: randomUUID(), confirm: true, revision: preview.revision }
    }
    const failed = await prepare()
    // The Codex row is written before the handoff version is checked. A
    // conflict must leave both the active session and the disk copy unchanged.
    const conflict = vi.spyOn(HandoffStore.prototype, 'save').mockRejectedValueOnce(Error('STALE_REVISION'))
    try {
      await expect(f.request('handoff/start', failed)).rejects.toThrow('STALE_REVISION')
      expect((await f.poll(a.id)).profile).toBe('local')
    } finally {
      conflict.mockRestore()
    }
    await f.restart()
    expect((await f.poll(a.id)).profile).toBe('local')
    const input = await prepare()
    const duplicate = await prepare()
    const status = await f.request<HandoffStatus>('handoff/start', input)
    expect(status.to).toEqual(a.status.to)
    expect(status.handoffId).toBe(a.status.handoffId)
    expect(await f.request('handoff/start', input)).toEqual(status)
    await expect(f.request('handoff/start', duplicate)).rejects.toThrow('STALE_REVISION')
    await f.restart()
    expect(await f.poll(a.id)).toMatchObject({ profile: 'aria', settings: { effort: 'low', model: 'sample' } })
    await expect(
      f.request('agent/send', { id: a.id, text: '旧草稿', revision: target.revision, messageId: randomUUID() }),
    ).rejects.toThrow('STALE_REVISION')
    expect((await f.calls()).some((c) => c.method === 'turn/start')).toBe(false)
    await f.send(a.id, '下一步')
    const turns = (await f.calls()).filter((c) => c.method === 'turn/start')
    expect(turns).toHaveLength(1)
    expect(turns[0].params.additionalContext.aria_handoff.value).toBe(a.preview.text)
    await expect(f.request('handoff/preview', proposal)).rejects.toThrow('HANDOFF_LOCKED')
  } finally {
    await f.close()
  }
}, 30000)

test('失败首轮切换配置后仅手动新建线程，已有答复后再次失败可以预览交接', async () => {
  const f = await setup()
  try {
    const { id } = await f.request('agent/create', { workspace: 'scratch' })
    const settings = { model: 'sample', effort: 'low', disabled: [] }
    await f.request('agent/configure', { id, revision: 0, settings })
    await f.send(id, '模拟失败')
    await f.retire(id, false)
    const failed = await f.poll(id)
    expect(failed.canRecover).toBe(true)
    expect(failed.canEditRetry).toBe(false)
    await expect(f.send(id, '未确认切换', { retryOf: failed.runId })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    const change = { id, revision: failed.revision, settings, profile: 'aria', confirm: true }
    const changed = await f.request('agent/recover', change)
    expect(changed).toMatchObject({ profile: 'aria', settings, canResume: false, runId: failed.runId })
    await expect(f.request('agent/recover', change)).rejects.toThrow('STALE_REVISION')
    const actions = async () =>
      (await f.calls()).map((c) => c.method).filter((m) => ['turn/start', 'thread/start', 'thread/resume'].includes(m))
    await f.request('agent/send', { id, text: '模拟失败', revision: failed.revision, messageId: failed.runId })
    expect(await actions()).toEqual(['thread/start', 'turn/start'])
    await f.send(id, '接着写', { retryOf: failed.runId })
    await f.restart()
    expect((await f.poll(id)).entries.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['接着写'])
    expect(await actions()).toEqual(['thread/start', 'turn/start', 'thread/start', 'turn/start'])
    await f.send(id, '模拟失败')
    const history = await f.poll(id)
    expect(history.canRecover).toBeFalsy()
    await expect(
      f.request('agent/recover', { ...change, profile: 'local', revision: history.revision }),
    ).rejects.toThrow('HANDOFF_BLOCKED')
    const { preview, status } = await f.start('codex', id, local)
    expect(preview.text).toContain('接着写')
    expect(preview.text).not.toContain('请检查本机 Codex')
    expect(status.delivery).toBe('ready')
    expect((await f.calls()).filter((c) => c.method === 'turn/start')).toHaveLength(3)
  } finally {
    await f.close()
  }
}, 30000)

test('旧网关待首发可在无 CLI 时改交直连，失败回滚，保留原摘要且无自动发送', async () => {
  const f = await setup()
  try {
    await f.request(
      'drafts',
      draftFixture({
        profile: {
          format: 'openai-responses',
          name: '直连',
          baseUrl: 'https://direct.invalid/v1',
          model: 'sample',
          apiKey: 'fixture',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    )
    const [draft] = await f.request<{ localId: string; binding: string }[]>('drafts')
    const a = await f.start('direct', f.source, local)
    await f.retire(a.id)
    expect((await f.poll(a.id)).settings?.gateway?.id).toBe('retired')
    await expect(f.request('agent/send', { id: a.id })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    const proposal = {
      from: { engine: 'codex', conversationId: a.id },
      strategy: 'summary',
      retarget: a.status.handoffId,
      to: { providerId: 'local:' + draft!.localId, binding: 'local:' + draft!.binding, model: 'sample' },
    }
    const preview = await f.request<HandoffPreview>('handoff/preview', proposal)
    expect(preview.text).toEqual(a.preview.text)
    const input = { ...proposal, revision: preview.revision, confirm: true, actionId: randomUUID() }
    const failed = vi.spyOn(HandoffStore.prototype, 'save').mockRejectedValueOnce(Error('SAVE_FAILED'))
    try {
      await expect(f.request('handoff/start', input)).rejects.toThrow('SAVE_FAILED')
    } finally {
      failed.mockRestore()
    }
    expect((await f.poll(a.id)).settings?.gateway?.id).toBe('retired')
    const status = await f.request<HandoffStatus>('handoff/start', input)
    expect(status).toMatchObject({ to: { engine: 'direct' }, awaitingMessage: true, handoffId: a.status.handoffId })
    expect(await f.request('handoff/start', input)).toEqual(status)
    await f.restart(true)
    expect(await f.request('handoff/status?id=' + a.status.handoffId)).toEqual(status)
    await expect(f.poll(a.id)).rejects.toThrow('NOT_FOUND')
    expect((await f.calls()).some((c) => c.method === 'turn/start')).toBe(false)
  } finally {
    await f.close()
  }
}, 30000)
test('已完成的旧网关可交给同一配置中的原生模型，不恢复旧线程', async () => {
  const f = await setup()
  try {
    const a = await f.start('direct', f.source, local)
    await f.send(a.id, '继续整理')
    await f.retire(a.id, false)
    expect((await f.poll(a.id)).canResume).toBe(false)
    for (const action of ['send', 'steer', 'review', 'compact', 'fork', 'configure', 'resources'])
      await expect(f.request('agent/' + action, { id: a.id })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    const b = await f.start('codex', a.id, local)
    expect(b.preview.text).toContain('继续整理')
    expect((await f.calls()).filter((c) => c.method === 'turn/start')).toHaveLength(1)
  } finally {
    await f.close()
  }
}, 30000)

test('旧网关待首发改选本机模型，确认时不发送，首条只附带原摘要一次', async () => {
  const f = await setup()
  try {
    const a = await f.start('direct', f.source, local)
    await f.retire(a.id, false)
    const proposal = {
      from: { engine: 'codex', conversationId: a.id },
      to: local,
      strategy: 'summary',
      retarget: a.status.handoffId,
    }
    const preview = await f.request<HandoffPreview>('handoff/preview', proposal)
    expect(preview.text).toEqual(a.preview.text)
    const status = await f.request<HandoffStatus>('handoff/start', {
      ...proposal,
      revision: preview.revision,
      actionId: randomUUID(),
      confirm: true,
    })
    expect(status.to).toEqual(a.status.to)
    expect((await f.poll(a.id)).settings?.gateway).toBeUndefined()
    expect((await f.calls()).some((c) => c.method === 'turn/start')).toBe(false)
    await f.send(a.id, '继续')
    await f.send(a.id, '然后')
    const turns = (await f.calls()).filter((c) => c.method === 'turn/start')
    expect(turns.map((c) => c.params.additionalContext.aria_handoff?.value)).toEqual([a.preview.text, undefined])
  } finally {
    await f.close()
  }
}, 30000)
