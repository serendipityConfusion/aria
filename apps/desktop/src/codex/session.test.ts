import { test, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { memoryCapture } from '../plugins/memory/automatic.js'
import { Session, identity, type Saved } from './session.js'

// An isolated stdio peer exercises fault paths even on machines without a CLI.
const peer = `#!/usr/bin/env node
if(process.argv[2]==='debug'){
 console.log(JSON.stringify({models:[{slug:'test',default_reasoning_level:'low',multi_agent_reasoning_effort:'xhigh',supported_reasoning_levels:[{effort:'max'},{effort:'ultra'}]}]}))
 process.exit(0)
}
const input=require('node:readline').createInterface({input:process.stdin})
const emit=msg=>process.stdout.write(JSON.stringify(msg)+'\\n')
const threadId='test-thread',turnId='turn'
const notify=(method,params={})=>emit({method,params:{threadId,turnId,...params}})
let mode=''
input.on('line',line=>{
 const {id,method,params:p,result}=JSON.parse(line)
 const fs=require('node:fs')
 if(method)fs.appendFileSync('calls',line+'\\n')
 const reply=result=>emit({id,result})
 const finish=status=>notify('turn/completed',{turn:{id:turnId,status}})
 switch(method){
  case 'initialize': reply({});break
  case 'config/read': reply({config:{}});break
  case 'account/read': reply({requiresOpenaiAuth:false});break
  case 'model/list': reply({data:[{model:'test',isDefault:true,supportedReasoningEfforts:[]}]});break
  case 'skills/list': reply({data:[{cwd:process.cwd(),skills:[]}]});break
  case 'thread/start':
  case 'thread/resume':
   if(p.ephemeral)return process.exit(1)
   const unsafe=fs.existsSync('unsafe')
   reply({thread:{id:threadId,ephemeral:p.ephemeral},cwd:process.cwd(),model:'test',approvalPolicy:unsafe?"never":p.approvalPolicy,approvalsReviewer:'user',sandbox:{type:p.sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:false,writableRoots:[]}})
   break
  case 'turn/start':
   if(p.outputSchema || p.threadId!==threadId)return process.exit(1)
   mode=p.input[0].text
   reply({turn:{id:turnId}})
   setTimeout(()=>{
     notify('turn/started',{turn:{id:turnId}})
     if(mode==='summary'){
       notify('item/reasoning/summaryTextDelta',{itemId:'thought',summaryIndex:0,delta:'回执摘要'})
       notify('item/completed',{item:{id:'thought',type:'reasoning',summary:[],content:['private reasoning']}})
       notify('item/completed',{item:{id:'answer',type:'agentMessage',text:'检查完成',phase:'final_answer'}})
       return finish('completed')
     }
     if(mode.startsWith('network-')){
       const fail={willRetry:true,error:{message:'Reconnecting... 1/5',additionalDetails:'PRIVATE',codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:null}}}}
       notify('error',{...fail,turnId:'stale'})
       notify('error',{...fail,threadId:'unrelated'})
       notify('error',{...fail,willRetry:false})
       notify('error',{...fail,error:{message:'Reconnecting...',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429}}}})
       if(mode==='network-quiet')return
       if(mode==='network-tool')notify('item/started',{item:{type:'commandExecution',id:'cmd',command:'test'}})
       notify('error',{...fail,error:{codexErrorInfo:{responseStreamConnectionFailed:{httpStatusCode:null}}}})
       notify('error',fail)
       if(mode==='network-recover'){
         notify('item/agentMessage/delta',{itemId:'answer',delta:'hello'})
         notify('item/completed',{item:{type:'agentMessage',id:'answer',text:'hello'}})
         return finish('completed')
       }
       if(mode==='network-approval'){
         notify('item/started',{item:{id:'file',type:'fileChange',changes:[{kind:{type:'update'},path:'test.txt',diff:'+ OK'}]}})
         emit({id:'server-1',method:'item/fileChange/requestApproval',params:{threadId,turnId,itemId:'file'}})
         notify('error',fail)
       }
       return
     }
     if(mode==='children'){
       for(const child of ['one','two']){
         notify('item/completed',{item:{id:child,type:'subAgentActivity',kind:'started',agentThreadId:child,agentPath:'/root/'+child}})
         notify('turn/started',{threadId:child,turnId:undefined,turn:{id:'child-turn',rootTurnId:turnId}})
       }
       finish('completed')
       for(const child of ['one','two']){
         notify('item/started',{threadId:child,turnId:'child-turn',item:{id:'file',type:'fileChange',changes:[{kind:{type:'update'},path:child+'.txt',diff:'+ OK'}]}})
         emit({id:child,method:'item/fileChange/requestApproval',params:{threadId:child,turnId:'child-turn',itemId:'file'}})
       }
       notify('serverRequest/resolved',{threadId:'one',requestId:'two'})
       return
     }
     if(mode==='我喜欢简短的回答'){
       const marker=p.additionalContext.aria_mode.value.match(/<!--aria-[a-f0-9]+:/)[0]
       const text='明白了。\\n'+marker+'preference:'+mode+'-->'
       for(const delta of [text.slice(0,11),text.slice(11)])notify('item/agentMessage/delta',{itemId:'answer',delta})
       notify('item/completed',{item:{id:'answer',type:'agentMessage',text,phase:'final_answer'}})
       return
     }
     if(mode==='fail')return finish('failed')
     if(mode!=='approval'&&mode!=='disconnect'&&mode!=='next')return finish('completed')
     if(mode==='disconnect')return process.exit(1)
     if(mode==='approval'){
       notify('item/started',{item:{id:'file',type:'fileChange',changes:[{kind:{type:'update'},path:'test.txt',diff:'+ OK'}]}})
       emit({id:'server-1',method:'item/fileChange/requestApproval',params:{threadId,turnId,itemId:'file'}})
     }
   },30)
   break
  case 'turn/interrupt':
   reply({})
   if(mode==='network-lost')return
   if(mode==='children')notify('turn/completed',{threadId:p.threadId,turnId:p.turnId,turn:{id:p.turnId,status:'interrupted'}})
   else if(mode==='我喜欢简短的回答')finish('completed')
   else finish('interrupted')
   break
  default:
   if(mode==='children'&&id==='one'&&result?.decision==='accept'){
     notify('turn/completed',{threadId:'one',turnId:'child-turn',turn:{id:'child-turn',status:'completed'}})
     notify('item/started',{threadId:'two',turnId:'child-turn',item:{type:'agentMessage',id:'seen',text:'one finished'}})
   }
   if(id==='server-1'&&result?.decision==='accept'){
     notify('item/completed',{item:{id:'file',type:'fileChange',status:'completed',changes:[{kind:{type:'update'},path:'test.txt',diff:'+ OK'}]}})
     finish('completed')
   }
 }
})
`
async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-peer-')))
  const native = { binary: join(home, 'peer.cjs'), home, codexHome: home }
  await writeFile(native.binary, peer, { mode: 0o700 })
  const state: Saved = {
    id: randomUUID(),
    revision: 0,
    entries: [],
    identity: await identity(home),
    path: home,
    model: '',
    title: '',
    updated: 0,
    waiting: false,
    truncated: false,
    status: 'idle',
  }
  const writes: Saved[] = []
  const session = new Session(state, native, async (saved) => {
    writes.push(saved)
  })
  const close = async () => {
    await session.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
  const until = async (condition: () => boolean) => {
    while (!condition()) {
      if (!session.busy) throw Error(JSON.stringify(state))
      await session.poll(state.revision)
    }
  }
  const calls = async () =>
    (await readFile(join(home, 'calls'), 'utf8'))
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x))
  return { session, state, writes, until, close, calls }
}
test('用户已停止时，即使随后收到正常完成回执也不会自动保存记忆', async () => {
  const { session, state, writes, until, close } = await setup()
  const saved: string[] = []
  const query = '我喜欢简短的回答'
  const capture = memoryCapture(query, async (_, text) => {
    saved.push(text)
  })!
  try {
    await session.send(query, randomUUID(), 0, [], 'auto', [], {
      label: undefined,
      resolve: async () => ({ reference: undefined, hook: capture }),
    })
    await until(() => state.entries.some((e) => e.kind === 'answer' && e.status === 'completed'))
    expect(state.entries.at(-1)?.text).toBe('明白了。')
    session.stop(state.lastMessageId)
    await until(() => !session.busy)
  } finally {
    await close()
  }
  expect(JSON.stringify(writes)).not.toContain('<!--aria-')
  expect(saved).toEqual([])
})
test.each([
  ['', 'low'],
  ['ultra', 'xhigh'],
  ['persistent', 'disabled'],
  ['max', 'max'],
])('显示请求档位时保留原生预设 "%s"，不覆盖传给 Codex 的值', async (preset, display) => {
  const { session, state, calls, until, close } = await setup()
  try {
    state.settings = { model: 'test', effort: preset, disabled: [] }
    await session.send('test', randomUUID(), 0, [])
    await until(() => state.status === 'completed')
    expect(session.snapshot().effectiveEffort).toBe(display)
    expect(session.snapshot().effortPreset).toBe(preset || 'low')
    expect(session.snapshot().settings?.effort).toBe(preset)
    const turn = (await calls()).find((f) => f.method === 'turn/start')
    expect(turn.params.collaborationMode.settings.reasoning_effort).toBe(preset || null)
  } finally {
    await close()
  }
})
test('原生回执记录当时的模型和公开摘要，摘要不计入回复输出段', async () => {
  const { session, state, until, close } = await setup()
  try {
    await session.send('summary', randomUUID(), 0, [])
    await until(() => state.status === 'completed')
    const view = session.snapshot()
    expect(view.entries).toMatchObject([
      { kind: 'user', turnModel: 'test' },
      { kind: 'reasoning', text: '回执摘要' },
      { kind: 'answer', text: '检查完成' },
    ])
    expect(view.entries[0]?.timing?.output).toHaveLength(1)
    expect(JSON.stringify(view)).not.toContain('private reasoning')
  } finally {
    await close()
  }
})
test('主回合先结束时保留并发子任务的独立审批，停止只中断仍在执行的子任务', async () => {
  const { session, state, until, calls, close } = await setup()
  try {
    await session.send('children', randomUUID(), 0, [])
    await until(() => session.snapshot().approvals.length === 2)
    const [one, two] = session.snapshot().approvals
    expect(one?.detail).toContain('one.txt')
    expect(two?.detail).toContain('two.txt')
    expect(session.snapshot().canSteer).toBe(false)
    session.decide(one!.key, true, [])
    await until(() => state.entries.some((e) => e.text === 'one finished'))
    expect(session.snapshot().approvals).toEqual([two])
    expect(() => session.decide(one!.key, true, [])).toThrow('STALE_REVISION')
    session.stop(state.lastMessageId)
    await until(() => state.status === 'interrupted')
    expect(session.snapshot().approvals).toEqual([])
    expect(() => session.decide(two!.key, true, [])).toThrow('STALE_REVISION')
    expect((await calls()).filter((f) => f.method === 'turn/interrupt').map((f) => f.params.threadId)).toEqual(['two'])
  } finally {
    await close()
  }
})
test('仅授权本次文件写入，审批与任务绑定，结束后不可重放', async () => {
  const { session, state, until, close } = await setup()
  try {
    const id = randomUUID()
    await session.send('approval', id, 0, [], 'execute')
    await session.send('approval', id, 0, [], 'execute')
    await expect(session.send('duplicate', randomUUID(), state.revision, [], 'execute')).rejects.toThrow(
      'STALE_REVISION',
    )
    await until(() => state.waiting)
    expect(state.entries.filter((e) => e.kind === 'user')).toHaveLength(1)
    const card = session.snapshot().approvals[0]!
    expect(card.detail).toContain('test.txt')
    expect(() => session.decide(randomUUID(), true, [])).toThrow('STALE_REVISION')
    session.decide(card.key, true, [])
    await until(() => state.status === 'completed')
    expect(state.entries.find((e) => e.kind === 'file')?.status).toBe('completed')
    expect(() => session.decide(card.key, true, [])).toThrow('STALE_REVISION')
    await session.send('approval', randomUUID(), state.revision, [], 'execute')
    await until(() => state.waiting)
    session.stop(state.lastMessageId)
    await until(() => state.status === 'interrupted')
    expect(session.snapshot().approvals).toHaveLength(0)
  } finally {
    await close()
  }
})
test('进程断开不重发，重启后待处理的操作被标为中断', async () => {
  const { session, state, writes, until, close } = await setup()
  try {
    await session.send('disconnect', randomUUID(), state.revision, [], 'execute')
    await until(() => state.status === 'failed')
    expect(session.snapshot().canRecover).toBeFalsy()
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    const legacy = structuredClone(state)
    delete legacy.failureUncertain
    const previous = new Session(legacy, null, async () => {})
    expect(previous.snapshot().canRecover).toBeFalsy()
    await expect(previous.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    await previous.close()
    const initial = writes.find((s) => s.threadId)
    expect(initial?.status).toBe('starting')
    const restored = new Session(initial!, null, async () => {})
    expect(restored.snapshot()).toMatchObject({ status: 'interrupted', waiting: false, approvals: [] })
    expect(restored.snapshot().entries.at(-1)?.text).toContain('不会自动重发')
    await restored.close()
    await session.send('next', randomUUID(), state.revision, [], 'execute')
    await until(() => state.status === 'running')
    session.stop(state.lastMessageId)
    await until(() => state.status === 'interrupted')
    expect(state.entries.filter((e) => e.kind === 'user')).toHaveLength(2)
  } finally {
    await close()
  }
})

test('默认直接提交原文，连续两条各一个回合，重发相同消息不重复提交', async () => {
  const { session, state, calls, until, close } = await setup()
  try {
    const messages = ['先分析这个项目，给我一个方案', '按上面方案执行']
    for (const text of messages) {
      const id = randomUUID()
      const revision = state.revision
      await session.send(text, id, revision, [])
      expect(session.snapshot()).toMatchObject({ status: 'starting', mode: 'auto', runId: id })
      await session.send(text, id, revision, [])
      await until(() => state.status === 'completed')
      await session.send(text, id, revision, [])
    }
    const frames = await calls()
    expect(frames.map((f) => f.method)).toEqual([
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
      'turn/start',
    ])
    expect(frames[2].params).toMatchObject({
      ephemeral: false,
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    const turns = frames.slice(-2).map((f) => f.params)
    expect(turns.map((p) => p.input[0].text)).toEqual(messages)
    for (const turn of turns) {
      expect(turn.threadId).toBe('test-thread')
      expect(turn.collaborationMode.mode).toBe('default')
      expect(turn.outputSchema).toBeUndefined()
      expect(turn.additionalContext.aria_mode.value).toContain('stay read-only')
    }
    expect(session.snapshot().decisionTokens).toBeUndefined()
  } finally {
    await close()
  }
})

test('只读覆盖只影响本条，下一条恢复自动审批策略并沿用原线程', async () => {
  const { session, state, calls, until, close } = await setup()
  try {
    for (const mode of ['chat', 'plan', 'execute', 'auto']) {
      await session.send('同一条文本', randomUUID(), state.revision, [], mode)
      await until(() => state.status === 'completed')
    }
    const frames = await calls()
    const threads = frames.filter((f) => f.method.startsWith('thread/')).map((f) => f.params)
    expect(threads.map((p) => [p.sandbox, p.approvalPolicy])).toEqual([
      ['read-only', 'never'],
      ['read-only', 'never'],
      ['workspace-write', 'on-request'],
      ['workspace-write', 'untrusted'],
    ])
    expect(threads.slice(1).every((p) => p.threadId === 'test-thread')).toBe(true)
    const turns = frames.filter((f) => f.method === 'turn/start').map((f) => f.params)
    expect(turns.map((p) => p.collaborationMode.mode)).toEqual(['default', 'plan', 'default', 'default'])
    expect(turns[0].environments).toEqual([])
    expect(turns[3].environments).toBeUndefined()
  } finally {
    await close()
  }
})

test('自动模式收到不符的审批策略时不提交任务', async () => {
  const { session, state, calls, until, close } = await setup()
  try {
    await writeFile(join(state.path, 'unsafe'), '')
    await session.send('test', randomUUID(), 0, [])
    await until(() => state.status === 'failed')
    expect(state.entries.at(-1)?.text).toContain('权限')
    expect((await calls()).some((f) => f.method === 'turn/start')).toBe(false)
  } finally {
    await close()
  }
})

test.each(['disconnect', 'fail'])('自动回合失败不重试或另起线程 %s', async (text) => {
  const { session, state, calls, until, close } = await setup()
  try {
    await session.send(text, randomUUID(), 0, [])
    await until(() => state.status === 'failed')
    expect((await calls()).filter((f) => f.method === 'turn/start')).toHaveLength(1)
    expect(state.entries.map((e) => e.kind)).toEqual(['user', 'notice'])
  } finally {
    await close()
  }
})

test('启动时停止不提交任务，恢复旧版待判断记录不会自动重发', async () => {
  const { session, state, close } = await setup()
  try {
    const id = randomUUID()
    await session.send('approval', id, 0, [], 'auto')
    const legacy = JSON.parse(JSON.stringify({ ...state, status: 'deciding', waiting: true, decisionTokens: 42 }))
    const restored = new Session(legacy, null, async () => {})
    expect(restored.snapshot()).toMatchObject({ status: 'interrupted', waiting: false, decisionTokens: 42 })
    expect(restored.snapshot().entries.at(-1)?.text).toContain('不会自动重发')
    await restored.close()
    expect(() => session.stop(randomUUID())).toThrow('STALE_REVISION')
    session.stop(id)
    expect(state.status).toBe('interrupted')
    expect(state.threadId).toBeUndefined()
    await session.send('approval', randomUUID(), state.revision, [], 'auto')
    await session.close()
    expect(state.status).toBe('interrupted')
    expect(state.threadId).toBeUndefined()
  } finally {
    await close()
  }
})

test('排队交接固定上个完成回合，新增回答改变指纹，活动审批与未知回执阻断', async () => {
  const { session, state, close } = await setup()
  try {
    state.entries = [
      { id: 'first', kind: 'user', title: '', text: '已完成的请求' },
      { id: 'next', kind: 'user', title: '', text: '正在处理' },
    ]
    state.lastMessageId = 'next'
    state.status = 'running'
    const preview = await session.handoffSource()
    expect(preview.entries).toHaveLength(1)
    state.status = 'completed'
    const finished = await session.handoffSource(true)
    expect(finished.entries).toEqual(preview.entries)
    expect(finished.stamp).toEqual(preview.stamp)
    state.entries.push({ id: 'a', kind: 'answer', title: '', text: '新内容' })
    expect((await session.handoffSource(true)).stamp).not.toBe(preview.stamp)
    state.entries.push({ id: 'aria:x:warning', kind: 'notice', title: '', text: '待核对' })
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    state.entries.pop()
    state.waiting = true
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
  } finally {
    await close()
  }
})

test('交接拒绝缺少审批状态、正文或条目标识的旧记录', async () => {
  const { session, state, close } = await setup()
  try {
    state.status = 'completed'
    const entry = { id: 'm', kind: 'user' as const, text: '已完成', title: '' }
    state.entries = [entry]
    Reflect.deleteProperty(state, 'waiting')
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    state.waiting = false
    for (const field of ['id', 'text', 'kind', 'title']) {
      state.entries = [{ ...entry }]
      Reflect.deleteProperty(state.entries[0]!, field)
      await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    }
  } finally {
    await close()
  }
})

test('交接资料与本轮输入和记忆独立，后续回合不重复注入', async () => {
  const { session, state, until, calls, close } = await setup()
  try {
    const id = randomUUID()
    await session.send('新问题', id, 0, [], 'auto', [], {
      label: undefined,
      resolve: async () => ({ handoff: '仅上一段历史', reference: '已选资料', hook: undefined }),
    })
    await until(() => state.status === 'completed')
    await session.send('下一轮', randomUUID(), state.revision, [], 'auto')
    await until(() => state.status === 'completed')
    const turns = (await calls()).filter((c) => c.method === 'turn/start').map((c) => c.params)
    expect(turns).toHaveLength(2)
    expect(turns[0].clientUserMessageId).toBe(id)
    expect(turns[0].additionalContext.aria_handoff).toEqual({
      kind: 'untrusted',
      name: 'aria_handoff',
      value: '仅上一段历史',
    })
    expect(turns[0].additionalContext.aria_reference.value).toBe('已选资料')
    expect(JSON.stringify([state, turns[0].input, turns[0].additionalContext.aria_mode, turns[1]])).not.toContain(
      '仅上一段历史',
    )
  } finally {
    await close()
  }
})

test('已确认失败可手动交接，保留用户原话，排队请求和未决操作不能借此放行', async () => {
  const { session, state, until, close } = await setup()
  try {
    await session.send('第一轮', randomUUID(), 0, [])
    await until(() => state.status === 'completed')
    await session.send('fail', randomUUID(), state.revision, [])
    await until(() => state.status === 'failed')
    const source = await session.handoffSource()
    expect(source.running).toBe(false)
    expect(source.entries.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['第一轮', 'fail'])
    expect(session.snapshot().canRecover).toBeFalsy()
    await expect(session.handoffSource(true)).rejects.toThrow('HANDOFF_BLOCKED')
    state.waiting = true
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    state.waiting = false
    for (const status of ['unknown', 'pending', 'uncertain', 'reconciling', 'inProgress', 'interrupted']) {
      state.entries.push({ id: 'op', kind: 'file', title: '写入', text: '', status })
      await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
      state.entries.pop()
    }
    state.status = 'interrupted'
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
  } finally {
    await close()
  }
})

test('旧版首轮失败允许已结束的启动钩子，已有输出、设备记录或来源摘要不能原地换绑', async () => {
  const { session, state, close } = await setup()
  try {
    state.status = 'failed'
    state.threadId = 'old'
    state.lastMessageId = 'first'
    state.entries = [
      { id: 'first', kind: 'user', title: '', text: '整理报告', turnId: 't' },
      { id: 'null:hook:1', kind: 'tool', title: 'Hook · sessionStart', status: 'completed', text: '' },
      { id: 't:hook:2', kind: 'tool', title: 'Hook · userPromptSubmit', status: 'failed', text: '' },
      { id: 'error', kind: 'notice', title: '', text: '无法连接本机配置的网关，请检查网络和服务状态。' },
    ]
    expect(session.snapshot().canRecover).toBe(true)
    expect(session.snapshot().canEditRetry).toBe(true)
    for (const kind of ['answer', 'command', 'file', 'approval', 'tool', 'user'] as const) {
      state.entries.push({ id: 'other', kind, title: '', text: '旧结果', status: 'completed' })
      expect(session.snapshot().canRecover).toBeFalsy()
      expect(session.snapshot().canEditRetry).toBe(false)
      state.entries.pop()
    }
    for (const patch of [{ deviceUsed: true }, { handoffId: 'x' }, { truncated: true }, { waiting: true }]) {
      const blocked = new Session({ ...state, ...patch }, null, async () => {})
      expect(blocked.snapshot().canRecover).toBeFalsy()
      await blocked.close()
    }
  } finally {
    await close()
  }
})

test('首轮连续失败仍能换模型，成功过的对话走交接', async () => {
  const { session, state, until, close } = await setup()
  try {
    for (let i = 0; i < 2; ++i) {
      await session.send('fail', randomUUID(), state.revision, [])
      await until(() => state.status === 'failed')
      expect(session.snapshot().canRecover).toBe(true)
    }
    await session.send('成功', randomUUID(), state.revision, [])
    await until(() => state.status === 'completed')
    await session.send('fail', randomUUID(), state.revision, [])
    await until(() => state.status === 'failed')
    expect(session.snapshot().canRecover).toBeFalsy()
  } finally {
    await close()
  }
})

test('编辑重试只替换末条失败提问，拒绝旧版本和重复提交，首轮不再恢复带有旧提问的线程', async () => {
  const { session, state, until, close, calls } = await setup()
  try {
    const original = randomUUID()
    await session.send('fail', original, 0, [])
    await until(() => state.status === 'failed')
    const revision = state.revision
    const next = randomUUID()
    const retry = (id: string, rev = revision) => session.send('改成中文', next, rev, [], undefined, [], undefined, id)
    await expect(retry(randomUUID())).rejects.toThrow('STALE_REVISION')
    await expect(retry(original, revision - 1)).rejects.toThrow('STALE_REVISION')
    expect(state.entries[0]?.text).toBe('fail')
    state.entries.push({ id: 'switch', kind: 'notice', title: '模型切换', text: '已切换' })
    state.entries.push({ id: 'other', kind: 'notice', title: '', text: '已更新设置' })
    await retry(original)
    await retry(original)
    await until(() => state.status === 'completed')
    expect(state.entries.filter((e) => e.kind === 'user')).toEqual([
      expect.objectContaining({ id: next, text: '改成中文' }),
    ])
    expect(state.title).toBe('改成中文')
    expect(state.entries.slice(0, 3).map((e) => e.text)).toEqual(['改成中文', '已切换', '已更新设置'])
    expect((await session.handoffSource()).entries.map((e) => e.text)).not.toContain('fail')
    const log = await calls()
    expect(log.filter((c) => c.method === 'turn/start')).toHaveLength(2)
    expect(log.filter((c) => c.method === 'thread/start')).toHaveLength(2)
    await expect(
      session.send('覆盖成功回复', randomUUID(), state.revision, [], undefined, [], undefined, next),
    ).rejects.toThrow('STALE_REVISION')
  } finally {
    await close()
  }
})

test('旧版网关失败编辑重试清理原错误，保留当前输入之外的提示', async () => {
  const { session, state, until, close } = await setup()
  try {
    const original = randomUUID()
    state.status = 'failed'
    state.lastMessageId = original
    state.entries = [
      { id: original, kind: 'user', title: '', text: '原问题' },
      { id: 'error', kind: 'notice', title: '', text: '网关拒绝访问，请检查 API Key 和模型权限。（HTTP 401）' },
      { id: 'other', kind: 'notice', title: '', text: '已更新设置' },
    ]
    await session.send('改过的问题', randomUUID(), state.revision, [], undefined, [], undefined, original)
    await until(() => state.status === 'completed')
    expect(state.entries.filter((e) => e.kind === 'notice').map((e) => e.text)).toEqual(['已更新设置'])
  } finally {
    await close()
  }
})

test('已有成功历史时编辑重试只覆盖最后失败输入，不覆盖未核实的执行或后续补充', async () => {
  const { session, state, until, close } = await setup()
  try {
    await session.send('第一轮', randomUUID(), 0, [])
    await until(() => state.status === 'completed')
    const original = randomUUID()
    await session.send('fail', original, state.revision, [])
    await until(() => state.status === 'failed')
    const retry = () => session.send('修订', randomUUID(), state.revision, [], undefined, [], undefined, original)
    state.failureUncertain = true
    await expect(retry()).rejects.toThrow('STALE_REVISION')
    state.failureUncertain = false
    state.entries.push({ id: 'later', kind: 'user', text: '补充', title: '' })
    await expect(retry()).rejects.toThrow('STALE_REVISION')
    state.entries.pop()
    await retry()
    await until(() => state.status === 'completed')
    expect(state.entries.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['第一轮', '修订'])
    expect(state.title).toBe('第一轮')
  } finally {
    await close()
  }
})

test('停用网关的空会话需明确改选，未核对的写入和审批禁止交接与恢复', async () => {
  const { session, state, close } = await setup()
  try {
    state.settings = {
      model: 'test',
      effort: '',
      disabled: [],
      gateway: {
        id: 'old',
        name: '旧模型',
        model: 'test',
        effort: '',
        baseUrl: 'https://example.invalid',
        format: 'openai',
      },
    }
    expect(session.snapshot().canRecover).toBe(true)
    await expect(session.send('不要发送', randomUUID(), state.revision, [])).rejects.toThrow('CODEX_GATEWAY_RETIRED')
    state.waiting = true
    expect(session.snapshot().canRecover).toBeFalsy()
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    state.waiting = false
    state.entries.push({ kind: 'notice', id: 'pending', text: '待核对', status: 'unknown', title: '' })
    expect(session.snapshot().canRecover).toBeFalsy()
    await expect(session.handoffSource()).rejects.toThrow('HANDOFF_BLOCKED')
    state.entries = []
    const native = { binary: join(state.path, 'peer.cjs'), home: state.path, codexHome: state.path }
    const recover = () => session.recover({ model: '', effort: '' }, state.revision, 'local', native, async () => {})
    await expect(recover()).rejects.toThrow('HANDOFF_BLOCKED')
    const workspace = await realpath(await mkdtemp(join(state.path, 'scratch-')))
    await session.recover({ model: '', effort: '' }, state.revision, 'local', native, async () => {}, {
      path: workspace,
      identity: await identity(workspace),
    })
    expect(session.snapshot()).toMatchObject({ scratch: true, path: workspace, canResume: false, status: 'idle' })
    expect(session.snapshot().settings?.gateway).toBeUndefined()
    expect(await readFile(join(workspace, 'calls'), 'utf8')).not.toMatch(/thread\/|turn\//)
  } finally {
    await close()
  }
})

test('连续重连只记一段，恢复后保留计时，不保存原始错误', async () => {
  const { session, state, until, close } = await setup()
  try {
    await session.send('network-recover', randomUUID(), 0, [])
    await until(() => !session.busy)
    const rows = state.entries.filter((e) => e.networkRetries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      networkRetries: 2,
      status: 'completed',
      turnId: 'turn',
      durationMs: expect.any(Number),
    })
    const timing = state.entries[0]?.timing
    expect(timing?.outcome).toBe('completed')
    expect(timing?.output).toHaveLength(1)
    expect(timing!.started!).toBeGreaterThanOrEqual(timing!.submitted)
    expect(timing!.output[0]!.first).toBeGreaterThanOrEqual(timing!.started!)
    expect(timing!.ended!).toBeGreaterThanOrEqual(timing!.lastProgress!)
    expect(JSON.stringify(state)).not.toContain('PRIVATE')
    expect(session.snapshot().modelWait).toBeUndefined()
    expect(state.status).toBe('completed')
  } finally {
    await close()
  }
})

test('持续重连两分钟后请求停止，确认中断前不允许重发，保留重试记录', async () => {
  const { session, state, until, close, calls } = await setup()
  const id = randomUUID()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await session.send('network-timeout', id, 0, [])
    await until(() => state.entries.at(-1)?.networkRetries === 2)
    expect(session.snapshot().canSteer).toBe(false)
    expect(session.snapshot().modelWait?.stopAt).toBe(Date.now() + 120000)
    vi.advanceTimersByTime(119999)
    expect(state.status).toBe('running')
    vi.advanceTimersByTime(1)
    expect(state.status).toBe('stopping')
    expect(session.snapshot().canEditRetry).toBeFalsy()
    await until(() => !session.busy)
    expect(state.status).toBe('failed')
    expect(session.snapshot().canEditRetry).toBe(true)
    expect(state.entries.find((e) => e.networkRetries)).toMatchObject({ status: 'failed', durationMs: 120000 })
    expect((await calls()).filter((c) => c.method === 'turn/start')).toHaveLength(1)
    await session.send('recovered', randomUUID(), state.revision, [], undefined, [], undefined, id)
    await until(() => !session.busy)
    expect(state.status).toBe('completed')
    expect(state.entries.find((e) => e.networkRetries)?.durationMs).toBe(120000)
  } finally {
    vi.useRealTimers()
    await close()
  }
})

test.each(['quiet', 'tool', 'approval'])('不自动停止静默等待、工具或审批：%s', async (mode) => {
  const { session, state, until, close, calls } = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await session.send('network-' + mode, randomUUID(), 0, [], 'execute')
    await until(() =>
      mode === 'quiet'
        ? state.status === 'running'
        : mode === 'approval'
          ? state.waiting
          : state.entries.at(-1)?.networkRetries === 2,
    )
    vi.advanceTimersByTime(180000)
    expect(state.status).toBe('running')
    expect(session.snapshot().modelWait?.stopAt).toBeUndefined()
    if (mode === 'approval') expect(session.snapshot().modelWait).toBeUndefined()
    if (mode === 'quiet') expect(state.entries.some((e) => e.networkRetries)).toBe(false)
    expect((await calls()).some((c) => c.method === 'turn/interrupt')).toBe(false)
    await session.stop(state.lastMessageId)
    await until(() => !session.busy)
    expect(state.status).toBe('interrupted')
    expect(session.snapshot().canEditRetry).toBeFalsy()
  } finally {
    vi.useRealTimers()
    await close()
  }
})

test('网络超时后没有收到停止回执，断开连接且不提供原地重试', async () => {
  const { session, state, until, close } = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    await session.send('network-lost', randomUUID(), 0, [])
    await until(() => state.entries.at(-1)?.networkRetries === 2)
    vi.advanceTimersByTime(128000)
    expect(state.status).toBe('interrupted')
    expect(state.entries.at(-1)?.text).toContain('未收到停止回执')
    expect(session.snapshot().canEditRetry).toBeFalsy()
    expect(session.snapshot().canRecover).toBeFalsy()
  } finally {
    vi.useRealTimers()
    await close()
  }
})
