import { expect, test } from 'vitest'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, realpath, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session, identity, type Saved } from './session.js'
import { imageInputs } from './images.js'
import { projectEvent, type Transcript } from './events.js'
import { ChildTurns } from './children.js'
import { forkCommand } from './terminal.js'

test('CLI 分支命令只引用本机可信路径和原生线程号，正确处理空格和单引号', () => {
  const native = { binary: '/bin/codex', home: '/tmp', codexHome: '/tmp/独立 配置' }
  const id = randomUUID()
  expect(forkCommand(native, "/tmp/a'b", id)).toBe(
    "CODEX_HOME='/tmp/独立 配置' '/bin/codex' fork --no-daemon --cd '/tmp/a'\\''b' " + id,
  )
  expect(() => forkCommand(native, '/tmp', '--last')).toThrow()
  expect(() => forkCommand(native, '/tmp/line\nbreak', id)).toThrow()
})

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
test('附件只能传入有限大小和数量的图片数据，不能指定本机路径或远程地址', () => {
  expect(imageInputs([png])).toEqual([{ type: 'image', url: png }])
  for (const image of [
    ['file:///tmp/image.png'],
    ['https://example.org/a.png'],
    [{ path: '/tmp/b' }],
    [png.replace('png', 'jpeg')],
    [png.repeat(2)],
    Array(5).fill(png),
    [png + 'a'.repeat(14_000_000)],
  ]) {
    expect(() => imageInputs(image)).toThrow('CODEX_IMAGES')
  }
})
test('工具活动只展示状态和必要信息，不保存 Hook 源码、原始图片或工具参数', () => {
  const view: Transcript = { entries: [], truncated: false }
  const run = {
    id: 'h',
    eventName: 'preToolUse',
    handlerType: 'command',
    sourcePath: 'private',
    entries: [{ text: 'private' }],
  }
  for (const status of ['running', 'completed'])
    projectEvent(view, 'hook/' + (status === 'running' ? 'started' : 'completed'), {
      turnId: 't',
      run: { ...run, status },
    })
  for (const item of [
    { id: 'w', type: 'webSearch', query: '查询', results: ['private'] },
    { id: 'im', type: 'imageGeneration', result: 'private', savedPath: '/tmp/proof.png' },
    { id: 'a', type: 'mcpToolCall', server: 'foo', pluginId: 'demo', tool: 'query', arguments: { data: 'private' } },
    { id: 'c', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'private' },
  ])
    projectEvent(view, 'item/completed', { turnId: 't', item })
  expect(view.entries.map((e) => e.title)).toEqual([
    'Hook · preToolUse',
    '网络搜索',
    '生成图片',
    'demo · foo · query',
    '启动子代理',
  ])
  expect(view.entries[0]?.status).toBe('completed')
  expect(JSON.stringify(view)).not.toContain('private')
})
test('只接受本轮由父代理启动的子任务，拒绝陌生线程、过期回合和重放', () => {
  const children = new ChildTurns()
  const p = { threadId: 'child', turn: { id: 't', rootTurnId: 'root' } }
  expect(children.start(p, 'root')).toBeUndefined()
  children.observe('parent', {
    type: 'collabAgentToolCall',
    tool: 'spawnAgent',
    senderThreadId: 'other',
    receiverThreadIds: ['child'],
  })
  expect(children.start(p, 'root')).toBeUndefined()
  children.observe('parent', {
    type: 'subAgentActivity',
    kind: 'started',
    agentThreadId: 'child',
    agentPath: '/root/a',
  })
  expect(children.start(p, 'stale')).toBeUndefined()
  expect(children.start(p, 'root')?.label).toContain('/root/a')
  expect(children.current({ threadId: 'child', turnId: 't2' })).toBeUndefined()
  expect(children.current({ threadId: 'other', turnId: 't' })).toBeUndefined()
  expect(children.current({ threadId: 'child', turnId: 't' })).toBeDefined()
  children.clear()
  expect(children.current({ threadId: 'child', turnId: 't' })).toBeUndefined()
})

async function fixturePlugin(home: string, binary: string) {
  const market = join(home, 'market')
  const root = join(market, 'plugins', 'aria-unit')
  await mkdir(join(market, '.agents/plugins'), { recursive: true })
  await mkdir(join(root, '.codex-plugin'), { recursive: true })
  await mkdir(join(root, 'skills/tester'), { recursive: true })
  await writeFile(
    join(market, '.agents/plugins/marketplace.json'),
    JSON.stringify({
      name: 'aria-test',
      plugins: [
        {
          name: 'aria-unit',
          source: { source: 'local', path: './plugins/aria-unit' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Productivity',
        },
      ],
    }),
  )
  await writeFile(
    join(root, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: 'aria-unit',
      description: 'Aria fixture',
      version: '1.0.0',
      skills: './skills/',
    }),
  )
  await writeFile(
    join(root, 'skills/tester/SKILL.md'),
    '---\nname: tester\ndescription: Local fixture for Aria\n---\nNATIVE_PLUGIN_SKILL_PROOF',
  )
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home }, timeout: 5000 }
  execFileSync(binary, ['plugin', 'marketplace', 'add', market], options)
  await writeFile(
    join(home, 'hooks.json'),
    JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo PRIVATE_HOOK_COMMAND' }] }] },
    }),
  )
}
// Exercise both wire formats using only temporary homes and a loopback Responses fixture.
test.skipIf(!process.env.ARIA_TEST_CODEX_BIN).each([false, true])(
  '原生协作、子代理审批和线程操作 v2=%s',
  async (v2) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-native-')))
    const cwd = join(home, 'project')
    await mkdir(cwd)
    const requests: any[] = []
    const server = createServer(async (req, res) => {
      if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
      let body = ''
      for await (const b of req) body += b
      const input = JSON.parse(body)
      const n = requests.push(input)
      const child =
        JSON.stringify(input.input).includes('ARIA_CHILD') &&
        !input.input.some((x: any) => x.type === 'function_call_output' && x.call_id === 'call1')
      const tool = (name: string, args: object, namespace?: string) => ({
        type: 'function_call',
        id: 'fc_' + n,
        call_id: 'call' + n,
        name,
        namespace,
        arguments: JSON.stringify(args),
      })
      const spawn = input.input.find((x: any) => x.type === 'function_call_output' && x.call_id === 'call1')
      const answer = child ? 'child finished' : 'root finished ' + n
      const last = input.input.at(-1)
      const item =
        last?.type === 'message' && last.content?.[0]?.text === 'inspect'
          ? tool('exec_command', { cmd: 'printf check > readonly.txt', login: false })
          : n === 1
            ? tool(
                'spawn_agent',
                { message: 'ARIA_CHILD', ...(v2 && { task_name: 'test', fork_turns: 'none' }) },
                v2 ? 'collaboration' : 'multi_agent_v1',
              )
            : child && n <= 3
              ? tool('exec_command', { cmd: 'printf denied > child.txt', login: false })
              : !v2 && spawn && n <= 3
                ? tool(
                    'wait_agent',
                    { targets: [JSON.parse(spawn.output).agent_id], timeout_ms: 10000 },
                    'multi_agent_v1',
                  )
                : {
                    type: 'message',
                    id: 'msg_' + n,
                    role: 'assistant',
                    content: [{ type: 'output_text', text: answer, annotations: [] }],
                    status: 'completed',
                  }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const id = 'resp_' + n
      const emit = (type: string, fields: object) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
      emit('response.created', { response: { id, status: 'in_progress', output: [] } })
      emit('response.output_item.added', {
        output_index: 0,
        item: item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : item,
      })
      if (item.type === 'message')
        emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: answer })
      emit('response.output_item.done', { output_index: 0, item })
      emit('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      })
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error()
    await writeFile(
      join(home, 'config.toml'),
      `model="gpt-5.4"
model_provider="mock"
[features]
multi_agent_v2=${v2}
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${addr.port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
[analytics]
enabled=false
`,
    )
    const native = { binary: process.env.ARIA_TEST_CODEX_BIN!, home, codexHome: home }
    const state: Saved = {
      id: randomUUID(),
      revision: 0,
      entries: [],
      identity: await identity(cwd),
      path: cwd,
      model: '',
      title: '',
      updated: 0,
      waiting: false,
      truncated: false,
      status: 'idle',
    }
    const session = new Session(state, native, async () => {})
    const finish = async (s: Session) => {
      while (s.busy && !s.state.waiting) await s.poll(s.state.revision)
      expect(s.state.status, JSON.stringify(s.snapshot())).toBe('completed')
    }
    try {
      if (!v2) {
        await fixturePlugin(home, native.binary)
        const ext = session.extensions
        const market = await ext.plugins(false)
        const plugin = market.plugins.find((x) => x.marketplace === 'aria-test')!
        expect(plugin).toMatchObject({ name: 'aria-unit', version: '1.0.0', available: true, installed: false })
        const preview = await ext.preview(plugin.key)
        expect(preview.skills).toEqual(['aria-unit:tester'])
        expect(JSON.stringify([preview, market])).not.toContain(home)
        await expect(ext.install(plugin.key)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
        expect(await ext.install(preview.confirmation)).toEqual({ enabled: true, apps: [] })
        await expect(ext.install(preview.confirmation)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
        await expect(ext.preview(plugin.key)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
        expect(requests).toHaveLength(0)
      }
      const inventory = await session.nativeCatalog()
      expect(inventory.features).toContainEqual({ name: 'multi_agent_v2', enabled: v2 })
      expect(inventory.features).toContainEqual({ name: 'hooks', enabled: true })
      expect(inventory.features).toContainEqual({ name: 'plugins', enabled: true })
      expect(JSON.stringify(inventory)).not.toContain(home)
      const skills: string[] = []
      if (!v2) {
        expect(inventory.plugins).toContainEqual({ name: 'aria-unit@aria-test', enabled: true })
        expect(inventory.hooks).toContainEqual(
          expect.objectContaining({ event: 'userPromptSubmit', trust: 'untrusted' }),
        )
        expect(JSON.stringify(inventory)).not.toContain('PRIVATE_HOOK_COMMAND')
        const plugin = (await session.resources()).skills.find((s) => s.name === 'aria-unit:tester')
        expect(plugin).toBeDefined()
        skills.push(plugin!.id)
      }
      await session.send('check', randomUUID(), 0, skills, undefined, [png])
      while (session.busy && !state.waiting) await session.poll(state.revision)
      const card = session.snapshot().approvals[0]
      expect(card?.agent, JSON.stringify(session.snapshot())).toContain('子代理')
      expect(card!.detail).toContain('child.txt')
      session.decide(card!.key, false, [])
      await finish(session)
      expect(() => session.decide(card!.key, true, [])).toThrow('STALE_REVISION')
      await expect(stat(join(cwd, 'child.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(state.entries.some((e) => e.agent && e.text === 'child finished')).toBe(true)
      expect(state.entries.some((e) => e.title === '启动子代理')).toBe(true)
      expect(JSON.stringify(requests[0].input)).toContain('input_image')
      expect(JSON.stringify(state)).not.toContain('base64')
      if (v2) return
      expect(JSON.stringify(requests[0].input)).toContain('NATIVE_PLUGIN_SKILL_PROOF')
      const fork = await session.fork(randomUUID(), { path: cwd, identity: state.identity }, state.revision)
      expect(fork.threadId).not.toEqual(state.threadId)
      const branch = new Session(fork, native, async () => {})
      try {
        await branch.send('branch-only', randomUUID(), fork.revision, [])
        await finish(branch)
        expect(JSON.stringify(requests.at(-1).input)).toContain('check')
        expect(JSON.stringify(state.entries)).not.toContain('branch-only')
      } finally {
        await branch.close()
      }
      const scratch = join(home, 'scratch')
      await mkdir(scratch)
      const separated = await session.fork(
        randomUUID(),
        { path: scratch, identity: await identity(scratch) },
        state.revision,
      )
      expect(separated.path).toBe(scratch)
      const startReview = state.entries.length
      await session.nativeAction('review', state.revision)
      await finish(session)
      expect(state.entries.at(-1)?.text).toContain('root finished')
      expect(state.entries.slice(startReview).filter((e) => e.kind === 'answer')).toHaveLength(1)
      await session.nativeAction('compact', state.revision)
      await finish(session)
      expect(state.entries.some((e) => e.title === '压缩上下文' && e.status === 'completed')).toBe(true)
      await expect(
        session.configure({ model: '', effort: '', disabled: [], permissions: 'danger-full-access' }, state.revision),
      ).rejects.toThrow('CODEX_SETTINGS')
      await session.configure({ model: '', effort: '', disabled: [], permissions: 'read-only' }, state.revision)
      await expect(session.extensions.plugins(false)).rejects.toThrow('FORBIDDEN')
      await expect(session.extensions.apps()).rejects.toThrow('FORBIDDEN')
      await expect(session.servers()).rejects.toThrow('FORBIDDEN')
      await expect(session.send('bypass', randomUUID(), state.revision, [], 'execute')).rejects.toThrow(
        'CODEX_SETTINGS',
      )
      await session.send('inspect', randomUUID(), state.revision, [])
      await finish(session)
      expect(JSON.stringify(requests.at(-1).tools)).not.toContain('web_search')
      expect(JSON.stringify(requests.at(-1).input.at(-1))).toMatch(
        /Operation not permitted|Read-only|Permission denied|denied|rejected/i,
      )
      await expect(stat(join(cwd, 'readonly.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      await session.configure({ model: '', effort: '', disabled: [], permissions: 'on-request' }, state.revision)
      await session.send('selective approval', randomUUID(), state.revision, [])
      await finish(session)
      expect(session.snapshot().settings?.permissions).toBe('on-request')
      await session.configure({ model: '', effort: '', disabled: [] }, state.revision)
      await session.send('normal', randomUUID(), state.revision, [])
      await finish(session)
      expect(JSON.stringify(requests.at(-1).tools)).toContain('multi_agent_v1')
    } finally {
      await session.close()
      server.closeAllConnections()
      server.close()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  45000,
)
