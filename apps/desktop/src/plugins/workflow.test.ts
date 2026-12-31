import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { owner } from '@aria/assistant-core'
import { openHost } from '../host.js'
import { Mac, root, identity } from '../codex/mac-fixture.js'
import { expect, test, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { template, inputFor, parameters, fill, totals, type Board, type Experience } from '@aria/contracts/workflows'
import { workflowProvider } from './workflow.js'

const first = { role: 'plan', prompt: '规划 {{主题}}', needs: [], skill: '', confirm: true }
const second = { ...first, role: 'review', prompt: '复查', needs: [0], confirm: false }
const t = { version: 1, name: '示例', stages: [first, second] }
const target = { binding: 'local:abc', version: 'xyz', label: 'mock', rate: 2 }
const start = {
  action: 'start',
  template: t,
  values: { 主题: '内部草稿' },
  targets: [target, target],
  minutes: 0,
  tokens: 0,
  cost: 0,
}
test('strict portable templates, ordered dependencies and literal parameter expansion', () => {
  expect(parameters(template(t))).toEqual(['主题'])
  expect(fill(first.prompt, { 主题: '$& {{extra}}' })).toBe('规划 $& {{extra}}')
  for (const v of [
    { ...t, version: 2 },
    { ...t, targets: [] },
    { ...t, stages: [] },
    ...[
      { needs: [0] },
      { needs: [-1] },
      { role: 'skill', skill: 'clock.city', confirm: false },
      { role: 'review', skill: 'clock.city' },
      { prompt: '{{bad name}}' },
      { prompt: '{{a}}', token: 'key' },
    ].map((p) => ({ ...t, stages: [{ ...first, ...p }] })),
  ])
    expect(() => template(v)).toThrow()
  expect(() => fill('{{constructor}}', {})).toThrow()
})
test('encrypted assistant queue serializes claims, recovers uncertain work and isolates project experience', async () => {
  const db = new Database(await createPgliteDriver())
  const key = randomBytes(32)
  let revoked = false
  const open = () =>
    workflowProvider(
      db,
      key,
      () => {},
      async (_, id) => ({
        task: null,
        messages: [],
        events: [],
        lastEventSeq: 0,
        fileScope: {
          version: 1,
          state: revoked ? 'revoked' : 'selected',
          directories: [{ rootId: 'folder', identity: id, path: 'app', alias: 'alias' }],
        },
      }),
      async () => [],
      async () => [{ id: 'clock.city', version: '1.0.0' }],
    )
  let store = await open()
  const call = (body?: unknown, assistant = 'main') =>
    store.request({
      assistant,
      url: 'workflows',
      method: body ? 'POST' : 'GET',
      body: body ? { projectVersion: 1, ...body } : body,
    }) as Promise<Board>
  try {
    const manualNote = { action: 'projectNote', category: '常用命令', text: ' pnpm test ', project: 'one' }
    await expect(call({ ...manualNote, projectVersion: 2 })).rejects.toThrow()
    await expect(call({ ...manualNote, text: ' ' })).rejects.toThrow()
    await expect(call({ ...manualNote, category: '未知' })).rejects.toThrow()
    expect(await call(manualNote)).not.toHaveProperty('notes')
    store = await open()
    const read = (project: string) => call({ action: 'notes', project }) as unknown as Promise<Experience[]>
    expect(await read('two')).toEqual([])
    const saved = await read('one')
    expect(saved).toMatchObject([{ source: '常用命令', text: 'pnpm test' }])
    const quote = { action: 'quoteNote', project: 'one', id: saved[0]!.id }
    const edit = { ...quote, action: 'editNote', text: ' pnpm lint ' }
    const before = (await call()).revision
    expect(await call(quote)).toBe('pnpm test')
    expect((await call()).revision).toBe(before)
    for (const request of [quote, edit]) {
      await expect(call(request, 'life')).rejects.toThrow()
      await expect(call({ ...request, project: 'two' })).rejects.toThrow()
      await expect(call({ ...request, projectVersion: 2 })).rejects.toThrow()
      revoked = true
      await expect(call(request)).rejects.toThrow()
      revoked = false
    }
    await expect(call({ ...edit, text: ' ' })).rejects.toThrow()
    await expect(call({ ...edit, text: 'x'.repeat(2001) })).rejects.toThrow()
    const updates = await Promise.allSettled([call(edit), call(edit)])
    expect(updates.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    await expect(call(quote)).rejects.toThrow()
    await expect(call({ ...start, project: 'one', note: quote.id })).rejects.toThrow()
    await expect(call({ ...quote, action: 'forget' })).rejects.toThrow()
    const [latest] = await read('one')
    expect(latest).toMatchObject({
      source: '常用命令',
      text: 'pnpm lint',
      created: saved[0]!.created,
      edited: expect.any(Number),
    })
    expect(await call({ ...quote, id: latest!.id })).toBe('pnpm lint')
    await call({ action: 'forget', project: 'one', id: latest!.id })
    await call({ action: 'parallel', parallel: 1 })
    const a = (await call({ ...start, tokens: 5 })).runs[0]!.id
    const b = (await call(start)).runs[0]!.id
    const action = (id: string, action: string, fields = {}) => call({ id, index: 0, action, ...fields })
    await action(a, 'approve')
    await action(b, 'approve')
    const both = await Promise.allSettled([action(a, 'claim'), action(b, 'claim')])
    expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    const state = await call()
    const busy = state.runs.find((r) => r.status === 'running')!.id
    store = await open()
    expect((await call({ action: 'recover' })).runs.find((r) => r.id === busy)?.status).toBe('check')
    await expect(action(busy, 'approve')).rejects.toThrow()
    await action(busy, 'retry')
    if (busy === a) await action(a, 'limits', { cost: 0, tokens: 0, minutes: 0 })
    await action(busy, 'approve')
    await action(a, 'claim')
    await action(a, 'finish', { text: 'private evidence', tokens: 10 })
    await action(a, 'limits', { index: 1, cost: 0, tokens: 5, minutes: 0 })
    await expect(action(a, 'finish', { text: 'duplicate', tokens: 10 })).rejects.toThrow()
    const paused = (await action(a, 'claim', { index: 1 })).runs.find((r) => r.id === a)!
    expect(paused.status).toBe('paused')
    expect(inputFor(paused)).toContain('private evidence')
    expect(totals(paused)).toEqual({ tokens: 10, cost: 0.00002, unknown: Number(busy === a) })
    await action(a, 'remember', { project: 'one' })
    const notes = (project: string, assistant = 'main') =>
      call({ action: 'notes', project }, assistant) as unknown as Promise<Experience[]>
    const note = (await notes('one'))[0]!
    expect(note.source).toContain(a)
    expect(await notes('two')).toEqual([])
    await expect(call({ action: 'notes', project: 'one', projectVersion: 2 })).rejects.toThrow()
    expect(await notes('one', 'life')).toEqual([])
    expect((await call(undefined, 'life')).runs).toEqual([])
    await expect(call({ ...start, note: note.id, project: 'two' })).rejects.toThrow()
    const reuse = (await call({ ...start, note: note.id, project: 'one' })).runs[0]!
    expect(inputFor(reuse)).toContain('private evidence')
    revoked = true
    await expect(notes('one')).rejects.toThrow()
    revoked = false
    await call({ action: 'editNote', project: 'one', id: note.id, text: 'corrected evidence' })
    const [edited] = await notes('one')
    expect(edited).toMatchObject({ source: note.source, text: 'corrected evidence' })
    await call({ action: 'forget', id: edited!.id, project: 'one' })
    expect((await call()).runs.find((r) => r.id === reuse.id)?.note).toBe('private evidence')
    expect(await notes('one')).toEqual([])
    expect(JSON.stringify((await db.sql().query('SELECT * FROM desktop_workflows')).rows)).not.toMatch(
      /private evidence|内部草稿/,
    )
    await action(b, 'claim')
    await action(b, 'pause')
    const next = (await action(b, 'finish', { text: 'ok', tokens: null })).runs.find((r) => r.id === b)!
    expect(next.status).toBe('paused')
    await action(b, 'limits', { index: 1, minutes: 0, tokens: 0, cost: 1 })
    await action(b, 'approve', { index: 1 })
    expect((await action(b, 'claim', { index: 1 })).runs.find((r) => r.id === b)?.reason).toContain('未知')
  } finally {
    await db.close()
  }
})

test('a different task in the stage conversation cannot supply a receipt, even with the same skill', async () => {
  const db = new Database(await createPgliteDriver())
  try {
    const stage = { ...first, role: 'skill', skill: 'clock.city' }
    let taskId = 'other'
    let version = '1.0.0'
    const provider = await workflowProvider(
      db,
      randomBytes(32),
      () => {},
      async () => ({
        conversationModel: {
          id: target.binding,
          modelRouteId: 'route',
          name: 'clock',
          model: 'test',
          profile: 'openai',
          destination: 'local',
          destinations: [],
          deviceAllowed: false,
        },
        task: {
          taskId,
          status: 'completed',
          mode: 'skill',
          retryAvailable: false,
          skill: { id: stage.skill, version: '1.0.0' },
        },
        messages: [
          { seq: 1, role: 'user', content: '阶段任务：规划 内部草稿', time: '' },
          { seq: 2, role: 'assistant', content: 'verified', time: '' },
        ],
        events: [{ seq: 1, type: 'message.created', taskId: 'first', data: { role: 'user' }, time: '' }],
        lastEventSeq: 1,
      }),
      async () => [],
      async () => [{ id: 'clock.city', version }],
    )
    const post = (body: object) =>
      provider.request({ assistant: 'main', method: 'POST', url: 'workflows', body }) as Promise<Board>
    const run = (await post({ ...start, template: { ...t, stages: [stage, second] } })).runs[0]!
    const key = { id: run.id, index: 0 }
    await post({ ...key, action: 'approve' })
    version = '2.0.0'
    expect((await post({ ...key, action: 'claim' })).runs[0]?.status).toBe('paused')
    version = '1.0.0'
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    await post({ ...key, action: 'attach', conversation: 'chat' })
    await post({ ...key, action: 'waiting', waiting: true })
    await post({ action: 'recover' })
    await expect(post({ ...key, action: 'retry' })).rejects.toThrow()
    const finish = { ...key, action: 'finish', text: 'unverified', tokens: 10 }
    await expect(post(finish)).rejects.toThrow()
    taskId = 'first'
    const result = (await post(finish)).runs[0]!
    expect(result.results).toEqual([{ text: 'verified', tokens: null, conversation: 'chat' }])
    await expect(post(finish)).rejects.toThrow()
  } finally {
    await db.close()
  }
})

test('desktop project notes follow the granted folder across conversations and restart, without reading files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-flow-'))
  const mac = new Mac()
  const seed = randomBytes(32)
  const open = () => openHost(dir, '../../plugins', mac.publicKey, seed)
  let host = await open()
  try {
    const runtime = host.runtime
    runtime.acceptDevice(mac)
    await vi.waitFor(async () => expect((await runtime.devices.status(owner)).device?.online).toBe(true))
    const folder = async (path: string) => {
      const id = await runtime.commands.create(owner)
      await runtime.devices.selectDirectory(
        owner,
        {
          revision: (await runtime.devices.status(owner)).revision,
          version: 0,
          forConversation: true,
          confirm: true,
          directory: { rootId: root.id, identity, path },
        },
        id,
      )
      return id
    }
    const a = await folder('源代码')
    const b = await folder('源代码')
    const other = await folder('其他项目')
    const post = (body: object) => host.request({ assistant: 'main', url: 'workflows', method: 'POST', body })
    const run = ((await post(start)) as Board).runs[0]!
    const key = { id: run.id, index: 0 }
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    await post({ ...key, action: 'finish', text: '项目的验证约定', tokens: 12 })
    await post({ ...key, action: 'remember', project: a, projectVersion: 1 })
    const notes = (project: string) => post({ action: 'notes', project, projectVersion: 1 })
    expect(await notes(b)).toMatchObject([{ text: '项目的验证约定' }])
    expect(await notes(other)).toEqual([])
    const original = ((await notes(b)) as Experience[])[0]!
    const quote = { action: 'quoteNote', project: b, projectVersion: 1, id: original.id }
    expect(await post(quote)).toBe('项目的验证约定')
    await post({ ...quote, action: 'editNote', project: a, text: '新的验证约定' })
    await expect(post(quote)).rejects.toThrow()
    const updated = ((await notes(b)) as Experience[])[0]!
    expect(updated.source).toBe(original.source)
    expect(await post({ ...quote, id: updated.id })).toBe('新的验证约定')
    await runtime.devices.selectDirectory(
      owner,
      { revision: (await runtime.devices.status(owner)).revision, version: 1, confirm: true, directory: null },
      a,
    )
    await expect(notes(a)).rejects.toThrow()
    await expect(post({ ...quote, project: a, id: updated.id })).rejects.toThrow()
    expect(mac.requests).toHaveLength(0)
    await host.close()
    host = await open()
    expect(await notes(b)).toMatchObject([{ text: '新的验证约定' }])
    expect(await post({ ...quote, id: updated.id })).toBe('新的验证约定')
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('project retrieval finds literal paths and source tasks without duplicating lexical matches', async () => {
  const { projectSearch } = await import('@aria/contracts/workflows')
  const find = projectSearch([
    { id: '1', created: 2, source: '周报 · 阶段 1', text: '测试通过，详情在 src/build.ts' },
    { id: '2', created: 1, source: '构建核对 · 阶段 2', text: '部署前执行 pnpm test' },
  ])
  expect(await find('src/BUILD.ts')).toEqual(['1'])
  expect(await find('构建核对')).toEqual(['2'])
  expect(await find('pnpm test')).toEqual(['2'])
  expect(await find('财务报销')).toEqual([])
})
