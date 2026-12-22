import { test, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexSnapshot, CodexSummary, CodexProject, CodexResources, AgentServerStatus } from '@aria/contracts'
import { openHost } from '../host.js'
import { approval, projectEvent, type Transcript } from './events.js'

test('过程说明在流式更新和完成后仍归入调用链路，未标阶段的正常回复照常显示', () => {
  const view: Transcript = { entries: [], truncated: false }
  const turnId = 'turn'
  const item = { id: 'step', type: 'agentMessage' }
  projectEvent(view, 'item/started', { turnId, item: { ...item, phase: 'commentary' } })
  projectEvent(view, 'item/agentMessage/delta', { turnId, itemId: item.id, delta: '正在检查' })
  expect(view.entries[0]).toMatchObject({ kind: 'commentary', text: '正在检查' })
  projectEvent(view, 'item/completed', { turnId, item })
  projectEvent(view, 'item/completed', { turnId, item: { ...item, id: 'reply', text: '完成' } })
  projectEvent(view, 'item/completed', { turnId, item: { ...item, id: 'final', phase: 'final_answer', text: '答复' } })
  expect(view.entries.map((e) => e.kind)).toEqual(['commentary', 'answer', 'answer'])
})

test('按同一轮的工具 ID 合并增量、差异和回执，未展示内容的操作不予授权', () => {
  const view: Transcript = { entries: [], truncated: false }
  const p = { turnId: 'turn', itemId: 'item' }
  expect(approval({ method: 'item/fileChange/requestApproval', params: p, id: 1 }, view)).toBeUndefined()
  projectEvent(view, 'item/fileChange/patchUpdated', {
    ...p,
    changes: [{ path: 'file', kind: { type: 'add' }, diff: '+ hello' }],
  })
  const change = approval({ method: 'item/fileChange/requestApproval', params: p, id: 2 }, view)!
  expect(change.view.detail).toContain('+ hello')
  expect(change.reply(true, null)).toEqual({ decision: 'accept' })
  const perms = approval(
    {
      method: 'item/permissions/requestApproval',
      params: { ...p, permissions: { network: { enabled: true }, fileSystem: null } },
      id: 'r',
    },
    view,
  )!
  expect(perms.reply(false, null)).toEqual({ permissions: {}, scope: 'turn' })
  expect(perms.reply(true, null)).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' })
  const question = approval(
    { method: 'item/tool/requestUserInput', params: { ...p, questions: [{ id: 'q', question: 'what?' }] }, id: 3 },
    view,
  )!
  expect(question.reply(true, ['x'])).toEqual({ answers: { q: { answers: ['x'] } } })
  expect(() => question.reply(true, [])).toThrow()
  projectEvent(view, 'item/agentMessage/delta', { ...p, itemId: 'answer', delta: 'hel' })
  projectEvent(view, 'item/completed', { ...p, item: { id: 'answer', type: 'agentMessage', text: 'hello' } })
  expect(view.entries.map((e) => e.text)).toEqual(['add file\n+ hello', 'hello'])
  projectEvent(view, 'item/plan/delta', { ...p, itemId: 'plan-id', delta: '初稿' })
  projectEvent(view, 'item/completed', { ...p, item: { id: 'plan-id', type: 'plan', text: '方案正文' } })
  expect(view.entries.filter((e) => e.kind === 'plan').map((e) => e.text)).toEqual(['方案正文'])
})

test('目录来自原生选择器，授权只用一次，按助手隔离，替换目录会阻止派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aria-codex-test-'))
  const path = join(root, 'project')
  await mkdir(path)
  await mkdir(join(root, 'data'))
  const host = await openHost(join(root, 'data'), '../../plugins', '1'.repeat(64), randomBytes(32), {
    binary: '/missing',
    home: root,
    codexHome: join(root, '.codex'),
  })
  const req = (url: string, body = {}, assistant = 'main', dir?: string) =>
    host.request({ url: 'agent/' + url, assistant, body, method: 'POST' }, dir)
  try {
    await expect(req('project', { path })).rejects.toThrow('FORBIDDEN')
    await expect(req('create', { workspace: 'scratch', path })).rejects.toThrow('INVALID_MESSAGE')
    const scratch = (await req('create', { workspace: 'scratch' })) as CodexSnapshot
    expect(scratch.path).toBe(join(await realpath(root), 'data', 'workspaces', scratch.id))
    await expect(req('project', {}, 'main', scratch.path)).rejects.toThrow('CODEX_PROJECT')
    await expect(req('poll', { id: scratch.id }, 'life')).rejects.toThrow('NOT_FOUND')
    await expect(
      req('send', { id: scratch.id, revision: 0, mode: 'other', messageId: randomUUID(), text: 'test' }),
    ).rejects.toThrow('INVALID_MESSAGE')
    expect(await host.request({ method: 'GET', url: 'agent/list', assistant: 'main' })).toMatchObject({ items: [] })
    await req('discard', { id: scratch.id })
    await expect(realpath(scratch.path)).rejects.toMatchObject({ code: 'ENOENT' })
    const nextDraft = (await req('create', { workspace: 'scratch' })) as CodexSnapshot
    await writeFile(join(nextDraft.path, 'keep.txt'), 'keep')
    await req('discard', { id: nextDraft.id })
    expect(await readFile(join(nextDraft.path, 'keep.txt'), 'utf8')).toBe('keep')
    const g = (await req('project', {}, 'main', path)) as CodexProject
    await expect(req('create', { grant: g.grant, confirm: true }, 'life')).rejects.toThrow('CODEX_PROJECT')
    const { id } = (await req('create', { grant: g.grant, confirm: true })) as CodexSummary
    await expect(req('create', { grant: g.grant, confirm: true })).rejects.toThrow('CODEX_PROJECT')
    await expect(req('poll', { id }, 'life')).rejects.toThrow('NOT_FOUND')
    await rename(path, path + '-old')
    await mkdir(path)
    const snap = (await req('send', { id, text: 'hello', revision: 0, messageId: randomUUID() })) as CodexSnapshot
    const next = (await req('poll', { id, revision: snap.revision })) as CodexSnapshot
    expect(next.status).toBe('failed')
    expect(next.entries.at(-1)?.text).toContain('替换')
    await req('remove', { id, confirm: true, revision: next.revision })
    await expect(req('poll', { id })).rejects.toThrow('NOT_FOUND')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('归档和改名按助手隔离，重启保留，删除需确认当前版本且保留项目文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aria-history-'))
  const project = join(root, 'project')
  const dir = join(root, 'data')
  const seed = randomBytes(32)
  await mkdir(dir)
  await mkdir(project)
  await writeFile(join(project, 'note.txt'), 'keep')
  const open = () =>
    openHost(dir, '../../plugins', '1'.repeat(64), seed, {
      binary: '/missing',
      home: root,
      codexHome: join(root, '.codex'),
    })
  let host = await open()
  const call = (url: string, body?: object, assistant = 'main', path?: string) =>
    host.request({ url: 'agent/' + url, assistant, body, method: body ? 'POST' : 'GET' }, path)
  try {
    const { grant } = (await call('project', {}, 'main', project)) as CodexProject
    const { id, updated } = (await call('create', { grant, confirm: true })) as CodexSummary
    const edit = (change: object, assistant = 'main') => call('history', { id, change }, assistant)
    await expect(edit({ archived: true }, 'life')).rejects.toThrow('NOT_FOUND')
    await expect(edit({ title: '   ' })).rejects.toThrow('INVALID_MESSAGE')
    await edit({ archived: true })
    await edit({ title: '  已归档项目  ' })
    await host.close()
    host = await open()
    await expect(call('list')).resolves.toMatchObject({ items: [{ id, title: '已归档项目', archived: true, updated }] })
    const archived = (await call('poll', { id })) as CodexSnapshot
    expect(archived).toMatchObject({ title: '已归档项目', archived: true, entries: [] })
    await edit({ archived: false })
    const restored = (await call('poll', { id })) as CodexSnapshot
    expect(restored).toMatchObject({ title: '已归档项目', archived: false, updated })
    await expect(call('remove', { id, confirm: true, revision: archived.revision })).rejects.toThrow('STALE_REVISION')
    await expect(call('remove', { id, revision: restored.revision })).rejects.toThrow('STALE_REVISION')
    await call('remove', { id, confirm: true, revision: restored.revision })
    await expect(call('list')).resolves.toMatchObject({ items: [] })
    expect(await readFile(join(project, 'note.txt'), 'utf8')).toBe('keep')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

// Opt in with an absolute path. No user config, login, remote model, or real project is involved.
test.skipIf(!process.env.ARIA_TEST_CODEX_BIN)(
  '真实 App Server：单回合处理、文件写入、审批、流式回复、重启续聊和中断',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'aria-codex-agent-')))
    const path = join(root, 'project'),
      codexHome = join(root, 'codex')
    await mkdir(path)
    await mkdir(codexHome)
    await mkdir(join(root, 'data'))
    const skillDir = join(codexHome, 'skills', 'aria-proof')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: aria-proof\ndescription: Test native skill.\n---\nARIA_SKILL_BODY_8831',
    )
    await writeFile(
      join(root, 'mcp.cjs'),
      `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,result:reply}=JSON.parse(line)
      if (method==='tools/call') {
        console.log(JSON.stringify({jsonrpc:'2.0',id:'question',method:'elicitation/create',params:{
          mode:'form',message:'Select a test color',requestedSchema:{type:'object',properties:{color:{type:'string',enum:['blue','green']}},required:['color']}
        }}))
        global.call=id
        return
      }
      if(id==='question'){
        console.log(JSON.stringify({jsonrpc:'2.0',id:global.call,result:{content:[{type:'text',text:'aria_result_'+reply?.content?.color}]}}))
        return
      }
      if(id==null)return
      const result=method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'aria-demo',version:'1.0.0'}}:
        method==='tools/list'?{tools:[{name:'proof',description:'Test tool',inputSchema:{type:'object',properties:{example:{type:'string'}}}}]}:{}
      console.log(JSON.stringify({id,result,jsonrpc:'2.0'}))
    })`,
    )
    const requests: any[] = []
    const firstTurns: string[] = []
    const pendingMain = Promise.withResolvers<void>()
    let count = 0,
      seenOutput = false,
      seenHistory = false
    const mock = createServer(async (req, res) => {
      if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
      let raw = ''
      for await (const b of req) raw += b
      const input = JSON.parse(raw)
      const preparing = firstTurns.length < 2
      if (preparing) firstTurns.push(raw)
      else requests.push(input)
      const n = preparing ? 4 : ++count
      seenOutput ||= input.input.some(
        (x: any) => x.type === 'function_call_output' && JSON.stringify(x).includes('aria_write_ok'),
      )
      if (n === 5) seenHistory = raw.includes('第一轮校验') && raw.includes('示例完成')
      const suffix = preparing ? 'pre_' + firstTurns.length : String(n)
      const id = 'resp_' + suffix
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const emit = (type: string, fields: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
      emit('response.created', { response: { id, status: 'in_progress', output: [] } })
      if (n >= 9) {
        pendingMain.resolve()
        return
      }
      const answer = preparing && firstTurns.length === 2 ? '<proposed_plan>\n第一轮校验\n</proposed_plan>' : '示例完成'
      const item =
        n === 7
          ? {
              type: 'function_call',
              id: 'fc_7',
              call_id: 'call_7',
              name: 'exec_command',
              arguments: JSON.stringify({
                cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: patch.txt\n+approval proof\n*** End Patch\nPATCH",
                login: false,
              }),
            }
          : n === 3
            ? {
                type: 'function_call',
                id: 'fc_3',
                call_id: 'call_3',
                namespace: 'mcp__aria_demo',
                name: 'proof',
                arguments: '{"example":"tool-argument"}',
              }
            : n <= 2
              ? {
                  type: 'function_call',
                  id: 'fc_' + n,
                  name: 'exec_command',
                  call_id: 'call_' + n,
                  arguments: JSON.stringify(
                    n === 1
                      ? { cmd: 'printf aria_write_ok > proof.txt && cat proof.txt', login: false }
                      : {
                          cmd: 'printf blocked > denied.txt',
                          login: false,
                          sandbox_permissions: 'require_escalated',
                          justification: '演示拒绝审批',
                        },
                  ),
                }
              : {
                  type: 'message',
                  id: 'msg_' + suffix,
                  role: 'assistant',
                  content: [{ type: 'output_text', text: answer, annotations: [] }],
                  status: 'completed',
                }
      emit('response.output_item.added', {
        output_index: 0,
        item: item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : item,
      })
      if (item.type === 'message') {
        emit('response.output_text.delta', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: answer.slice(0, 2),
        })
        await new Promise((resolve) => setTimeout(resolve, 350))
        emit('response.output_text.delta', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: answer.slice(2),
        })
      }
      emit('response.output_item.done', { output_index: 0, item })
      emit('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      })
      res.end()
    })
    mock.listen(0, '127.0.0.1')
    await once(mock, 'listening')
    const addr = mock.address()
    if (!addr || typeof addr === 'string') throw Error()
    await writeFile(
      join(codexHome, 'config.toml'),
      `model = "gpt-5.4"
model_reasoning_effort = "low"
model_provider = "mock"
[mcp_servers.aria_demo]
command = "${process.execPath}"
args = ["${join(root, 'mcp.cjs')}"]
env = { SENTINEL = "never-show-123" }
[sandbox_workspace_write]
writable_roots = ["/tmp"]
network_access = true
[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${addr.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
`,
    )
    const key = randomBytes(32)
    const open = () =>
      openHost(join(root, 'data'), '../../plugins', '1'.repeat(64), key, {
        binary: process.env.ARIA_TEST_CODEX_BIN!,
        codexHome,
        home: root,
      })
    let host = await open()
    const req = <T = CodexSnapshot>(url: string, body: object = {}, dir?: string) =>
      host.request({ assistant: 'main', url: 'agent/' + url, method: 'POST', body }, dir) as Promise<T>
    try {
      const scratch = await req<CodexSummary>('create', { workspace: 'scratch' })
      const { id } = scratch
      expect(scratch).toMatchObject({ scratch: true, mode: 'auto' })
      const initial = await req<CodexResources>('resources', { id })
      const writing = initial.skills.find((x) => x.name === 'writing.polish')!
      const chat = async (mode: 'chat' | 'plan', revision: number, text: string) => {
        let s = await req('send', {
          id,
          mode,
          revision,
          text,
          messageId: randomUUID(),
          skills: mode === 'chat' ? [writing.id] : [],
        })
        expect(s.status).toBe('starting')
        expect(s.mode).toBe(mode)
        while (s.status === 'starting' || s.status === 'running')
          s = (await req('poll', { id, revision: s.revision })) ?? s
        expect(s.status, JSON.stringify(s.entries)).toBe('completed')
        expect(s.mode).toBe(mode)
        return s
      }
      const daily = await chat('chat', 0, '先聊一个构想')
      expect(daily.usage?.total).toBe(12)
      expect(daily.decisionTokens).toBeUndefined()
      expect(firstTurns).toHaveLength(1)
      await expect(req('discard', { id })).rejects.toThrow('STALE_REVISION')
      expect(JSON.stringify(JSON.parse(firstTurns[0]!).tools)).not.toMatch(/exec_command|shell_command|mcp__aria_demo/)
      await writeFile(join(scratch.path, 'old.txt'), 'old')
      expect(firstTurns[0]).toContain('conversational assistant')
      expect(firstTurns[0]).toContain('保留原有事实')
      expect(firstTurns[0]).not.toContain('mcp__aria_demo')
      const { grant } = await req<CodexProject>('project', {}, path)
      await expect(req('attach', { id, grant, confirm: true, revision: 0 })).rejects.toThrow('STALE_REVISION')
      const linked = await req('attach', { id, grant, confirm: true, revision: daily.revision })
      expect(linked).toMatchObject({ scratch: false, path, mode: 'auto' })
      expect(linked.entries.some((e) => e.kind === 'notice' && e.text.includes(scratch.path))).toBe(true)
      expect(await readFile(join(scratch.path, 'old.txt'), 'utf8')).toBe('old')
      await expect(req('create', { grant, confirm: true })).rejects.toThrow('CODEX_PROJECT')
      await writeFile(join(path, 'AGENTS.md'), 'PROJECT_INSTRUCTIONS_7891')
      const plan = await chat('plan', linked.revision, '那下一步呢')
      expect(firstTurns).toHaveLength(2)
      expect(firstTurns[1]).toContain('先聊一个构想')
      expect(firstTurns[1]).toMatch(/plan mode/i)
      expect(firstTurns[1]).toContain('propose a plan without making changes')
      expect(firstTurns[1]).not.toContain('mcp__aria_demo')
      const catalog = await req<CodexResources>('resources', { id })
      expect(catalog.provider).toBe('mock')
      expect(catalog.account?.type).toBe('provider')
      expect(JSON.stringify(catalog)).not.toContain('never-show-123')
      expect(JSON.stringify(catalog)).not.toContain(codexHome)
      expect(catalog.servers).toContainEqual({ name: 'aria_demo', enabled: true })
      const skill = catalog.skills.find((x) => x.name === 'aria-proof')!
      expect(skill.description).toContain('native skill')
      const model = catalog.models.find((m) => m.id !== 'gpt-5.4' && m.efforts.includes('high'))!
      expect(model).toBeDefined()
      const settings = { model: model.id, effort: 'high', disabled: [] as string[] }
      const servers = await req<AgentServerStatus[]>('servers', { id })
      expect(servers.find((s) => s.name === 'aria_demo')?.tools).toContain('proof')
      for (const bad of [{ model: 'made-up' }, { effort: 'bad' }, { disabled: ['unknown'] }]) {
        await expect(
          req('configure', { id, revision: plan.revision, settings: { ...settings, ...bad } }),
        ).rejects.toThrow('CODEX_SETTINGS')
      }
      await expect(req('logout', { id, confirm: true })).rejects.toThrow('FORBIDDEN')
      let state = await req('configure', { id, revision: plan.revision, settings })
      const first = {
        id,
        mode: 'auto',
        revision: state.revision,
        messageId: randomUUID(),
        text: '按计划执行，完成第一轮校验',
      }
      await expect(req('send', { ...first, skills: ['0'.repeat(64)] })).rejects.toThrow('CODEX_SKILL_CHANGED')
      await expect(req('send', { ...first, mode: 'invalid' })).rejects.toThrow('INVALID_MESSAGE')
      state = await req('send', { ...first, skills: [skill.id] })
      expect(state.status).toBe('starting')
      const until = async (condition: () => boolean) => {
        while (!condition()) {
          if (['failed', 'interrupted', 'completed'].includes(state.status)) throw Error(JSON.stringify(state))
          state = (await req('poll', { id, revision: state.revision })) ?? state
        }
      }
      await until(() => state.waiting)
      expect(state.mode).toBe('auto')
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0].input)).toContain('第一轮校验')
      expect(state.approvals[0]?.detail).toContain('proof.txt')
      await expect(readFile(join(path, 'proof.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      state = await req('decide', { id, key: state.approvals[0]!.key, accept: true })
      await until(() => state.waiting)
      expect(requests).toHaveLength(2)
      expect(state.approvals[0]?.detail).toContain('denied.txt')
      const decision = { id, key: state.approvals[0]!.key, accept: false }
      await expect(
        host.request({ method: 'POST', assistant: 'main', url: 'workspace', body: { logout: true } }),
      ).rejects.toThrow('CODEX_BUSY')
      state = await req('decide', decision)
      await expect(req('decide', { ...decision, accept: true })).rejects.toThrow('STALE_REVISION')
      await until(() => state.waiting || state.entries.at(-1)?.kind === 'answer')
      expect(state.approvals[0]?.detail).toContain('proof')
      expect(state.approvals[0]?.detail).toContain('tool-argument')
      state = await req('decide', { id, key: state.approvals[0]!.key, accept: true, answers: [] })
      await until(() => state.waiting || state.entries.at(-1)?.kind === 'answer')
      expect(state.approvals[0]?.detail).toContain('Select a test color')
      state = await req('decide', { id, key: state.approvals[0]!.key, accept: true, answers: ['blue'] })
      await until(() => state.entries.some((e) => e.kind === 'answer' && e.text === '示例'))
      await until(() => state.status === 'completed')
      expect(requests).toHaveLength(4)
      expect(seenOutput).toBe(true)
      expect(JSON.stringify(requests[3].input)).toContain('aria_result_blue')
      expect(
        state.entries.some((e) => e.kind === 'tool' && e.title.includes('aria_demo') && e.status === 'completed'),
      ).toBe(true)
      expect(JSON.stringify(requests[0].input)).toContain('那下一步呢')
      expect(JSON.stringify(requests[0].input)).toContain('Handle the latest user message directly in this turn')
      expect(requests[0].model).toBe(settings.model)
      expect(requests[0].reasoning?.effort).toBe('high')
      expect(state.effectiveEffort).toBe('high')
      expect(JSON.stringify(requests[0].input)).toContain('ARIA_SKILL_BODY_8831')
      expect(JSON.stringify(requests[0].input)).toContain('PROJECT_INSTRUCTIONS_7891')
      expect(JSON.stringify(requests[0])).toContain('aria_demo')
      expect(await readFile(join(path, 'proof.txt'), 'utf8')).toBe('aria_write_ok')
      await expect(readFile(join(path, 'denied.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(state.entries.some((e) => e.kind === 'command' && e.text.includes('aria_write_ok'))).toBe(true)
      await host.close()
      host = await open()
      state = await req('poll', { id })
      expect(state.entries.at(-1)?.text).toBe('示例完成')
      expect(state.settings).toEqual(settings)
      state = await req('configure', {
        id,
        revision: state.revision,
        settings: { model: '', effort: '', disabled: ['aria_demo'] },
      })
      expect(state.model).toBe('gpt-5.4')
      expect(state.entries.at(-1)).toMatchObject({
        kind: 'notice',
        title: '模型切换',
        text: expect.stringContaining(model.id + ' → gpt-5.4'),
      })
      const disabled = await req<AgentServerStatus[]>('servers', { id })
      expect(disabled.find((s) => s.name === 'aria_demo')?.status).toBe('disabled')
      state = await req('send', { id, revision: state.revision, messageId: randomUUID(), text: '继续' })
      expect(state.mode).toBe('auto')
      await until(() => state.status === 'completed')
      expect(requests).toHaveLength(5)
      expect(state.decisionTokens).toBeUndefined()
      expect(seenHistory).toBe(true)
      expect(JSON.stringify(requests[4].input)).toContain('Handle the latest user message directly in this turn')
      expect(requests[4].model).toBe('gpt-5.4')
      expect(requests[4].reasoning?.effort).toBe('low')
      expect(state.effectiveEffort).toBe('low')
      expect(state.effortPreset).toBe('low')
      const tools = (request: any) =>
        JSON.stringify([request.tools, ...request.input.filter((x: any) => x.type === 'additional_tools')])
      expect(tools(requests[4])).toMatch(/exec_command|shell_command/)
      expect(tools(requests[4])).not.toContain('mcp__aria_demo')
      state = await chat('chat', state.revision, '按计划执行，完成第一轮校验')
      expect(requests).toHaveLength(6)
      expect(tools(requests[5])).not.toMatch(/exec_command|shell_command|mcp__aria_demo/)
      expect(JSON.stringify(requests[5].input)).toContain('第一轮校验')
      state = await req('send', { id, revision: state.revision, messageId: randomUUID(), text: '写入补丁' })
      await until(() => state.waiting)
      expect(requests).toHaveLength(7)
      expect(state.mode).toBe('auto')
      expect(tools(requests[6])).toMatch(/exec_command|shell_command/)
      const afterOverride = JSON.stringify(requests[6].input)
      expect(afterOverride.lastIndexOf('Handle the latest user message directly in this turn')).toBeGreaterThan(
        afterOverride.lastIndexOf('conversational assistant'),
      )
      expect(state.approvals[0]?.detail).toContain('patch.txt')
      expect(state.approvals[0]?.detail).toContain('approval proof')
      await expect(readFile(join(path, 'patch.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      state = await req('decide', { id, key: state.approvals[0]!.key, accept: true })
      await until(() => state.status === 'completed')
      expect(requests).toHaveLength(8)
      expect(await readFile(join(path, 'patch.txt'), 'utf8')).toContain('approval proof')
      state = await req('send', { id, revision: state.revision, messageId: randomUUID(), text: '停止测试' })
      await until(() => state.status === 'running')
      await pendingMain.promise
      const extra = { id, runId: state.runId, text: '补充要求', messageId: randomUUID() }
      await expect(req('steer', { ...extra, runId: 'stale' })).rejects.toThrow('STALE_REVISION')
      state = await req('steer', extra)
      expect(state.entries.at(-1)?.text).toBe('补充要求')
      await expect(req('stop', { id, runId: 'stale' })).rejects.toThrow('STALE_REVISION')
      state = await req('stop', { id, runId: state.runId })
      await until(() => state.status === 'interrupted')
      expect(state.entries.at(-1)?.text).toContain('已停止')
      expect(requests).toHaveLength(9)
      expect(state.mode).toBe('auto')
      for (const request of [...firstTurns.map((raw) => JSON.parse(raw)), ...requests]) {
        expect(request.text?.format?.type).not.toBe('json_schema')
      }
    } finally {
      await host.close()
      mock.closeAllConnections()
      mock.close()
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  45000,
)
