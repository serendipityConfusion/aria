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
import {
  template,
  inputFor,
  parameters,
  fill,
  firstEditable,
  stageHistory,
  stageKey,
  totals,
  type Board,
  type Flow,
  type Experience,
} from '@aria/contracts/workflows'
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
      { acceptance: '{{bad name}}' },
      { acceptance: 'x'.repeat(2001) },
      { acceptance: null },
      { reviewRequired: 'true' },
      { prompt: '{{a}}', token: 'key' },
    ].map((p) => ({ ...t, stages: [{ ...first, ...p }] })),
  ])
    expect(() => template(v)).toThrow()
  expect(() => fill('{{constructor}}', {})).toThrow()
})
test('human review survives reload, pins the exact draft, counts rework and only advances approved output', async () => {
  const db = new Database(await createPgliteDriver())
  const key = randomBytes(32)
  const open = () =>
    workflowProvider(
      db,
      key,
      () => {},
      async () => {
        throw Error()
      },
      async () => [],
      async () => [],
    )
  try {
    let provider = await open()
    const post = async (body: object) => {
      const board = (await provider.request({ assistant: 'main', method: 'POST', url: 'workflows', body })) as Board
      return board.runs[0]!
    }
    const reviewed = {
      ...t,
      stages: [
        { ...first, reviewRequired: true, acceptance: '核对 {{目标}}' },
        { ...second, reviewRequired: true },
      ],
    }
    expect(parameters(template(reviewed))).toEqual(['主题', '目标'])
    await expect(post({ ...start, template: reviewed })).rejects.toThrow()
    const run = await post({ ...start, template: reviewed, values: { ...start.values, 目标: '覆盖率' }, tokens: 9 })
    expect(inputFor(run)).toContain('验收要求：核对 覆盖率')
    const initial = stageKey(run)
    await post({ ...initial, action: 'approve' })
    await post({ ...initial, action: 'claim' })
    const draft = await post({ ...initial, action: 'finish', text: 'bad draft', tokens: 9 })
    expect(draft.status).toBe('review')
    expect(draft.results).toEqual([])
    expect(totals(draft)).toEqual({ tokens: 9, cost: 0.000018, unknown: 0 })
    provider = await open()
    expect(await post({ action: 'recover' })).toEqual(draft)
    const old = stageKey(draft)
    for (const action of ['approve', 'claim', 'retry', 'finish', 'remember'])
      await expect(post({ ...old, action, text: 'skip', tokens: 1 })).rejects.toThrow()
    await expect(post({ ...old, action: 'reject', feedback: '  ' })).rejects.toThrow()
    const revision = await post({ ...old, action: 'reject', feedback: '补充遗漏项' })
    expect(revision.status).toBe('confirm')
    expect(inputFor(revision)).toContain('补充遗漏项')
    expect(inputFor(revision)).toContain('bad draft')
    await expect(post({ ...initial, action: 'approve' })).rejects.toThrow()
    await post({ ...old, action: 'approve' })
    expect((await post({ ...old, action: 'claim' })).reason).toContain('Token')
    await post({ ...old, action: 'limits', cost: 0, minutes: 0, tokens: 20 })
    await post({ ...old, action: 'approve' })
    await post({ ...old, action: 'claim' })
    await expect(post({ ...initial, action: 'finish', text: 'stale', tokens: 2 })).rejects.toThrow()
    const revised = await post({ ...old, action: 'finish', text: 'good draft', tokens: 5 })
    expect(totals(revised).tokens).toBe(14)
    await expect(post({ ...old, action: 'accept' })).rejects.toThrow()
    const accept = { ...stageKey(revised), action: 'accept' }
    const next = await post(accept)
    await expect(post(accept)).rejects.toThrow()
    expect(next.status).toBe('queued')
    expect(totals(next).tokens).toBe(14)
    expect(inputFor(next)).toContain('good draft')
    expect(inputFor(next)).not.toMatch(/bad draft|补充遗漏项/)
    const last = stageKey(next)
    await post({ ...last, action: 'claim' })
    const final = await post({ ...last, action: 'finish', text: 'final', tokens: null })
    expect(final.status).toBe('review')
    expect(totals(final).unknown).toBe(1)
    const done = await post({ ...stageKey(final), action: 'accept' })
    expect(done.status).toBe('done')
    expect(done.results).toMatchObject([
      { acceptedAt: expect.any(Number) },
      { text: 'final', acceptedAt: expect.any(Number) },
    ])
    expect(totals(done)).toEqual(totals(final))
  } finally {
    await db.close()
  }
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
    const reviewed = (
      await post({ ...start, template: { ...t, stages: [{ ...stage, reviewRequired: true }, second] } })
    ).runs[0]!
    const task = stageKey(reviewed)
    await post({ ...task, action: 'approve' })
    await post({ ...task, action: 'claim' })
    await post({ ...task, action: 'attach', conversation: 'stage2' })
    const draft = (await post({ ...task, action: 'finish', text: 'spoof', tokens: 5 })).runs[0]!
    expect(draft.pendingReview).toMatchObject({ text: 'verified', tokens: null, conversation: 'stage2' })
    const stopped = (await post({ ...stageKey(draft), action: 'reject', feedback: '未满足要求' })).runs[0]!
    expect(stopped.status).toBe('stopped')
    expect(stopped.results).toEqual([])
    expect(stopped.revisions).toMatchObject([{ conversation: 'stage2', feedback: '未满足要求' }])
    expect(totals(stopped).unknown).toBe(1)
    for (const action of ['retry', 'approve', 'claim', 'accept', 'finish'])
      await expect(post({ ...stageKey(stopped), action })).rejects.toThrow()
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

async function flowStore(check: (post: (body: object) => Promise<Flow>, read: () => Promise<Board>) => Promise<void>) {
  const db = new Database(await createPgliteDriver())
  const key = randomBytes(32)
  const open = () =>
    workflowProvider(
      db,
      key,
      () => {},
      async () => {
        throw Error()
      },
      async () => [],
      async () => [],
    )
  try {
    const provider = await open()
    await check(
      async (body) => {
        const state = (await provider.request({ assistant: 'main', method: 'POST', url: 'workflows', body })) as Board
        return state.runs[0]!
      },
      async () => (await open()).request({ assistant: 'main', method: 'GET', url: 'workflows' }) as Promise<Board>,
    )
  } finally {
    await db.close()
  }
}

test('editing only the unexecuted suffix invalidates old approvals but preserves live receipts and budget', () =>
  flowStore(async (post, read) => {
    const run = await post({ ...start, cost: 50, values: { ...start.values, extra: 'discard' } })
    const original = stageKey(run)
    expect(run.values).toEqual(start.values)
    const edit = {
      action: 'edit',
      from: 0,
      id: run.id,
      stages: [first, second],
      targets: [target, target],
      values: start.values,
    }
    const preview = await post(edit)
    expect(preview.status).toBe('confirm')
    await expect(post(edit)).rejects.toThrow()
    await expect(post({ ...original, action: 'approve' })).rejects.toThrow()
    const key = stageKey(preview)
    const queued = await post({ ...key, action: 'approve' })
    expect(firstEditable(queued)).toBe(0)
    await expect(post({ ...edit, ...key })).rejects.toThrow()
    const active = await post({ ...key, action: 'claim' })
    expect(firstEditable(active)).toBe(1)
    const change = {
      action: 'edit',
      ...key,
      from: 1,
      stages: [
        { ...second, prompt: '整理 {{主题}}' },
        { ...second, needs: [1] },
      ],
      targets: [{ ...target, label: 'new', rate: 1 }, target],
      values: { 主题: '新目标' },
    }
    await expect(post(change)).rejects.toThrow()
    await post({ ...key, action: 'pause' })
    for (const patch of [
      { from: 0 },
      { targets: [target] },
      { values: {} },
      { stages: [{ ...second, needs: [1] }, second] },
      { targets: [target, { ...target, rate: 0 }] },
      { stages: [{ ...second, role: 'skill', skill: 'missing', confirm: true }, second] },
    ])
      await expect(post({ ...change, ...patch })).rejects.toThrow()
    const edited = await post(change)
    expect(edited.prompts).toEqual(['规划 内部草稿', '整理 新目标', '复查'])
    expect(edited.targets.map((t) => t.label)).toEqual(['mock', 'new', 'mock'])
    expect(edited.status).toBe('running')
    expect(edited.cost).toBe(50)
    await expect(post(change)).rejects.toThrow()
    await expect(post({ ...original, action: 'finish', text: 'old', tokens: 5 })).rejects.toThrow()
    const next = await post({ ...key, action: 'finish', text: 'live', tokens: 5 })
    expect(next.status).toBe('paused')
    expect(inputFor(next)).toContain('live')
    expect(totals(next).tokens).toBe(5)
    const saved = (await read()).runs[0]!
    expect(saved).toEqual(next)
    const trim = { action: 'edit', ...stageKey(next), from: 1, stages: [], targets: [], values: {} }
    const done = await post(trim)
    expect(done.status).toBe('done')
    expect(done.results).toEqual(next.results)
    const appended = await post({ ...change, ...stageKey(done) })
    expect(appended.status).toBe('confirm')
    expect(appended.results).toEqual(done.results)
    await expect(post({ ...stageKey(next), action: 'approve' })).rejects.toThrow()
  }))

test('a running stage may finish while editing, but recovery and review cannot be overwritten', () =>
  flowStore(async (post) => {
    const run = await post({ ...start, template: { ...t, stages: [{ ...first, reviewRequired: true }, second] } })
    const key = stageKey(run)
    const edit = { ...key, action: 'edit', from: 1, stages: [second], targets: [target], values: {} }
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    await post({ ...key, action: 'pause' })
    const check = await post({ ...key, action: 'interrupt' })
    expect(firstEditable(check)).toBe(1)
    const retried = await post({ ...key, action: 'retry' })
    expect(firstEditable(retried)).toBe(1)
    await expect(post({ ...edit, from: 0 })).rejects.toThrow()
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    await post({ ...key, action: 'pause' })
    const review = await post({ ...key, action: 'finish', text: 'check me', tokens: 5 })
    const edited = await post(edit)
    expect(edited.pendingReview).toEqual(review.pendingReview)
    await expect(post({ ...stageKey(review), action: 'accept' })).rejects.toThrow()
    const next = await post({ ...stageKey(edited), action: 'accept' })
    expect(next.status).toBe('paused')
    expect(next.uncertain).toBe(1)
    await post({ ...stageKey(next), action: 'approve' })
    await post({ ...stageKey(next), action: 'claim' })
    await post({ ...stageKey(next), action: 'pause' })
    await post({ ...stageKey(next), action: 'finish', text: 'reviewed', tokens: 3 })
    const extended = await post({ ...edit, ...stageKey(next), from: 2 })
    expect(extended.status).toBe('confirm')
    expect(extended.results).toHaveLength(2)
  }))

test('history replays every draft with its own input, reuses only preceding results and charges only new calls', () =>
  flowStore(async (post, read) => {
    const run = await post({
      ...start,
      tokens: 100,
      template: { ...t, stages: [first, { ...second, reviewRequired: true }, { ...second, needs: [1] }] },
      targets: [target, target, target],
    })
    const key = stageKey(run)
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    const queued = await post({ ...key, action: 'finish', text: 'plan', tokens: 11 })
    const sent = [inputFor(queued)]
    await post({ ...stageKey(queued), action: 'claim' })
    const draft = await post({ ...stageKey(queued), action: 'finish', text: 'draft', tokens: 6 })
    const reject = await post({ ...stageKey(draft), action: 'reject', feedback: 'rewrite' })
    expect(firstEditable(reject)).toBe(2)
    sent.push(inputFor(reject))
    await post({ ...stageKey(reject), action: 'approve' })
    await post({ ...stageKey(reject), action: 'claim' })
    const revised = await post({ ...stageKey(reject), action: 'finish', text: 'second version', tokens: 8 })
    const replay = { id: run.id, action: 'replay', from: 1, attempt: 1, continue: false }
    const preview = await post(replay)
    expect(inputFor(preview)).toBe(sent[1])
    expect(preview.pendingReview).toBeUndefined()
    expect(preview.status).toBe('confirm')
    expect(preview.results).toMatchObject([{ text: 'plan', reused: true }])
    expect(firstEditable(preview)).toBe(1)
    expect(preview.template.stages).toHaveLength(2)
    expect(totals(preview)).toEqual({ tokens: 0, cost: 0, unknown: 0 })
    const branch = stageKey(preview)
    await post({ ...branch, action: 'approve' })
    await post({ ...branch, action: 'claim' })
    const changed = await post({ ...branch, action: 'finish', text: 'different', tokens: 9 })
    const completed = await post({ ...stageKey(changed), action: 'accept' })
    expect(completed.status).toBe('done')
    expect(totals(completed).tokens).toBe(9)
    await post({ ...stageKey(revised), action: 'accept' })
    const saved = (await read()).runs.find((r) => r.id === run.id)!
    expect(saved.status).toBe('queued')
    expect(saved.results[1]!.text).toBe('second version')
    expect(totals(saved).tokens).toBe(25)
    expect(stageHistory(saved).map((r) => inputFor(saved, r.index, r.attempt))).toEqual([inputFor(run), ...sent])
    const initial = await post({ ...replay, attempt: 0, continue: true })
    expect(inputFor(initial)).toBe(sent[0])
    expect(initial.template.stages).toHaveLength(3)
    expect(initial.revisions).toEqual([])
    const fromFirst = await post({ ...replay, from: 0, attempt: 0 })
    expect(fromFirst.results).toEqual([])
    expect(inputFor(fromFirst)).toBe(inputFor(run))
    for (const patch of [{ attempt: 2 }, { attempt: -1 }, { from: 2, attempt: 0 }, { planVersion: 1 }]) {
      await expect(post({ ...replay, ...patch })).rejects.toThrow()
    }
  }))

test('replaying a revised stage keeps feedback only for the original input, with independent billing', () =>
  flowStore(async (post, read) => {
    const startRun = await post({
      ...start,
      template: { ...t, stages: [first, { ...second, reviewRequired: true }] },
      targets: [{ ...target, rate: 0 }, target],
    })
    const key = stageKey(startRun)
    await post({ ...key, action: 'approve' })
    await post({ ...key, action: 'claim' })
    const next = await post({ ...key, action: 'finish', text: 'shared', tokens: null })
    await post({ ...stageKey(next), action: 'claim' })
    const old = await post({ ...stageKey(next), action: 'finish', text: 'only for the old stage', tokens: 9 })
    const retry = await post({ ...stageKey(old), action: 'reject', feedback: 'private feedback' })
    await post({ ...stageKey(retry), action: 'approve' })
    await post({ ...stageKey(retry), action: 'claim' })
    const final = await post({ ...stageKey(retry), action: 'finish', text: 'revised', tokens: 11 })
    const branched = await post({ action: 'replay', id: final.id, from: 1, attempt: 1, continue: false })
    expect(totals(branched)).toEqual({ tokens: 0, unknown: 0, cost: 0 })
    const limit = await post({ ...stageKey(branched), action: 'limits', minutes: 0, tokens: 20, cost: 1 })
    expect(limit.cost).toBe(1)
    const edit = {
      action: 'edit',
      id: branched.id,
      from: 1,
      stages: [branched.template.stages[1]],
      targets: [target],
      values: {},
      keepDraft: true,
    }
    const same = await post(edit)
    expect(inputFor(same)).toContain('private feedback')
    const changed = await post({
      ...edit,
      planVersion: same.planVersion,
      targets: [{ ...target, binding: 'local:other' }],
    })
    expect(inputFor(changed)).not.toMatch(/private feedback|only for the old stage/)
    expect(inputFor(changed)).toContain('shared')
    expect(stageHistory(changed)).toHaveLength(1)
    expect((await read()).runs[1]).toEqual(final)
  }))
