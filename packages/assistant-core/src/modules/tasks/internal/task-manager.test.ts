import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { manualClock, sequentialIds } from '../../../platform/clock.js'
import type { Database } from '../../../platform/db.js'
import { testDatabase } from '../../../platform/testing.js'
import type { ApplyResult, FactSpec, Scope, TaskAction, TaskSnapshot } from '../contract/index.js'
import { tasksMigrations } from './schema.js'
import { TaskService } from './task-manager.js'

const scope: Scope = { userId: 'u1', assistantId: 'work', conversationId: 'c1' }
const calendar = {
  id: 'calendar.schedule',
  version: '1.0.0',
  facts: [
    { id: 'date', type: 'date', required: true, relativeTime: true, description: '日期' },
    { id: 'duration', type: 'duration', unit: 'minute', required: true, minimum: 5, maximum: 480, description: '时长' },
    { id: 'title', type: 'string', maxLength: 80, description: '标题' },
  ] satisfies FactSpec[],
}
const msg = (messageSeq: number) => ({ kind: 'message' as const, messageSeq })

let db: Database
let tasks: TaskService
let counter = 0
beforeEach(async () => {
  db = await testDatabase(tasksMigrations)
  tasks = new TaskService(db, manualClock(), sequentialIds())
  counter = 0
})
afterEach(async () => db.close())

type Body<K extends TaskAction['kind']> = Omit<Extract<TaskAction, { kind: K }>, 'actionId' | 'scope' | 'kind' | 'taskId' | 'expectedRevision'>
const apply = (action: TaskAction) => db.transaction(() => tasks.apply(action))
const ok = (r: ApplyResult): TaskSnapshot => {
  if (!r.ok) throw new Error(`expected ok, got ${r.code} ${r.detail ?? ''}`)
  return r.snapshot
}
const start = async (goal = '明天下午留时间写周报', s: Scope = scope) =>
  ok(await apply({ kind: 'start', actionId: `a${++counter}`, scope: s, goal, messageSeq: 1 }))
function on<K extends Exclude<TaskAction['kind'], 'start'>>(t: TaskSnapshot, kind: K, body: Body<K>, s: Scope = scope) {
  return apply({ kind, actionId: `a${++counter}`, scope: s, taskId: t.taskId, expectedRevision: t.revision, ...body } as TaskAction)
}

describe('TaskService', () => {
  it('追问只接受简短且不同的普通选项，结束任务后移除', async () => {
    const t = await start()
    const ask = (options: string[]) => on(t, 'ask', { question: '格式？', fields: [], options })
    for (const options of [['A', 'A'], ['A', '/stop'], ['A', '$helper'], ['A', 'B\nC']])
      expect(await ask(options)).toMatchObject({ code: 'INVALID_ACTION' })
    const options = ['JSON 插件包', '分文件源码']
    const waiting = ok(await ask(options))
    expect((await tasks.current(scope))?.pendingQuestion).toEqual({ text: '格式？', fields: [], options })
    expect(ok(await on(waiting, 'cancel', {})).pendingQuestion).toBeNull()
  })

  it('追问、补充、修正后仍是同一个任务，事实保留来源与历史', async () => {
    let t = await start()
    t = ok(await on(t, 'select_skill', { skill: calendar }))
    t = ok(await on(t, 'supply_facts', { facts: [{ field: 'date', value: '2026-12-14', source: msg(1), originalText: '明天' }] }))
    expect(t.missingFacts).toEqual(['duration'])
    t = ok(await on(t, 'ask', { question: '你想留多长时间？', fields: ['duration'] }))
    expect(t.status).toBe('waiting_input')
    t = ok(await on(t, 'supply_facts', { facts: [{ field: 'duration', value: 60, source: msg(3) }] }))
    t = ok(await on(t, 'resume', {}))
    expect(t).toMatchObject({ status: 'running', pendingQuestion: null, missingFacts: [] })
    t = ok(await on(t, 'supply_facts', { facts: [{ field: 'date', value: '2026-12-15', source: msg(5), originalText: '改到后天' }] }))
    expect(t.facts.date).toEqual({ value: '2026-12-15', source: msg(5), originalText: '改到后天', revision: t.revision })
    expect(t.facts.duration?.value).toBe(60)
    const history = await db.sql().query('SELECT count(*)::int AS n FROM task_facts WHERE field = $1', ['date'])
    expect(history.rows[0]!.n).toBe(2)
    t = ok(await on(t, 'complete', { answerMessageSeq: 7 }))
    expect(t).toMatchObject({ taskId: 'task_1', status: 'completed', revision: 8, outcome: { kind: 'answer', messageSeq: 7 } })
  })

  it('修订号过期时拒绝并返回最新快照', async () => {
    const t0 = await start()
    ok(await on(t0, 'select_skill', { skill: null }))
    const stale = await on(t0, 'ask', { question: '原文是什么？', fields: [] })
    expect(stale).toMatchObject({ ok: false, code: 'STALE_REVISION', snapshot: { revision: 2, mode: 'general' } })
  })

  it('相同动作 ID 重放返回原结果，载荷不同则拒绝', async () => {
    const t = await start()
    const action: TaskAction = { kind: 'select_skill', actionId: 'pick', scope, taskId: t.taskId, expectedRevision: 1, skill: calendar }
    const first = ok(await apply(action))
    const again = await apply({ ...action })
    expect(again).toEqual({ ok: true, snapshot: first, replayed: true })
    expect(await apply({ ...action, skill: null })).toMatchObject({ ok: false, code: 'ACTION_REUSED' })
    expect((await tasks.current(scope))?.revision).toBe(2)
  })

  it('拒绝不合法的事实，修订号不变', async () => {
    let t = await start()
    t = ok(await on(t, 'select_skill', { skill: calendar }))
    for (const facts of [
      [{ field: 'duration', value: '一小时', source: msg(2) }],
      [{ field: 'duration', value: 1, source: msg(2) }],
      [{ field: 'color', value: 'red', source: msg(2) }],
      [{ field: 'date', value: '2026-12-14', source: msg(0) }],
    ]) {
      expect(await on(t, 'supply_facts', { facts })).toMatchObject({ ok: false, code: 'INVALID_FACT' })
    }
    expect(await on(t, 'ask', { question: '颜色？', fields: ['color'] })).toMatchObject({ code: 'INVALID_FACT' })
    expect((await tasks.current(scope))?.revision).toBe(2)
  })

  it('其他用户、助手或会话不能读取或修改任务', async () => {
    const t = await start()
    for (const other of [{ ...scope, userId: 'u2' }, { ...scope, assistantId: 'life' }, { ...scope, conversationId: 'c2' }]) {
      expect(await tasks.get(other, t.taskId)).toBeNull()
      expect(await on(t, 'cancel', {}, other)).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    }
    expect(await tasks.current({ ...scope, userId: 'u2' })).toBeNull()
  })

  it('只允许合法的状态转移', async () => {
    let t = await start()
    expect(await on(t, 'resume', {})).toMatchObject({ code: 'INVALID_TRANSITION' })
    t = ok(await on(t, 'ask', { question: '原文是什么？', fields: [] }))
    expect(await on(t, 'complete', { answerMessageSeq: 3 })).toMatchObject({ code: 'INVALID_TRANSITION' })
    expect(await on(t, 'select_skill', { skill: null })).toMatchObject({ code: 'INVALID_TRANSITION' })
    t = ok(await on(t, 'cancel', {}))
    expect(t).toMatchObject({ status: 'cancelled', pendingQuestion: null })
    expect(await on(t, 'supply_facts', { facts: [{ field: 'x', value: 'y', source: msg(4) }] })).toMatchObject({ code: 'INVALID_TRANSITION' })
  })

  it('每个会话只有一个未结束的任务，结束后可以开始新任务', async () => {
    const t = await start()
    expect(await apply({ kind: 'start', actionId: 'dup', scope, goal: '另一个目标', messageSeq: 2 }))
      .toMatchObject({ ok: false, code: 'ACTIVE_TASK_EXISTS', snapshot: { taskId: t.taskId } })
    expect((await start('别的会话', { ...scope, conversationId: 'c2' })).taskId).toBe('task_2')
    ok(await on(t, 'fail', { code: 'MODEL_UNAVAILABLE' }))
    expect(await tasks.current(scope)).toBeNull()
    expect((await start('新目标')).taskId).toBe('task_3')
  })

  it('必须在事务内调用，外层事务回滚时任务一起消失', async () => {
    await expect(tasks.apply({ kind: 'start', actionId: 'x', scope, goal: 'g', messageSeq: 1 })).rejects.toThrow(/TX_REQUIRED/)
    await expect(db.transaction(async () => {
      await tasks.apply({ kind: 'start', actionId: 'y', scope, goal: 'g', messageSeq: 1 })
      throw new Error('event append failed')
    })).rejects.toThrow('event append failed')
    expect(await tasks.current(scope)).toBeNull()
  })
})
