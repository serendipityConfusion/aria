import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate } from '../../../platform/migrate.js'
import { manualClock } from '../../../platform/clock.js'
import type { Database } from '../../../platform/db.js'
import type { Scope } from '../../../platform/scope.js'
import { testDatabase } from '../../../platform/testing.js'
import type { AppendMessage, RecordEvent } from '../contract/index.js'
import { ConversationService } from './conversation-log.js'
import { conversationsMigrations } from './schema.js'

const scope: Scope = { userId: 'u1', assistantId: 'work', conversationId: 'c1' }
const other: Scope = { ...scope, userId: 'u2' }
let db: Database
let log: ConversationService

beforeEach(async () => {
  db = await testDatabase(conversationsMigrations)
  log = new ConversationService(db, manualClock())
  await db.transaction(() => log.create(scope))
})
afterEach(async () => db.close())

const tx = <T>(work: () => Promise<T>) => db.transaction(work)
const user = (clientMessageId: string, content: string, s: Scope = scope): AppendMessage =>
  ({ scope: s, clientMessageId, role: 'user', content })
const event = (type: RecordEvent['type'], data: Record<string, unknown> = {}, s: Scope = scope): RecordEvent =>
  ({ scope: s, type, data })

describe('ConversationService', () => {
  it('升级已有对话后可归档、重命名和恢复，保留原文和排序时间', async () => {
    await db.close()
    db = await testDatabase(conversationsMigrations.slice(0, 1))
    log = new ConversationService(db, manualClock())
    await tx(() => log.create(scope))
    await tx(() => log.append(user('m1', '第一条消息')))
    await migrate(db, conversationsMigrations)
    const before = await log.snapshot(scope)
    const [original] = await log.list(scope)
    expect(original).toMatchObject({ archived: false, title: '第一条消息' })
    for (const s of [other, { ...scope, assistantId: 'life' }])
      await expect(tx(() => log.organize(s, { archived: true }))).rejects.toThrow('NOT_FOUND')
    await tx(() => log.organize(scope, { archived: true }))
    await tx(() => log.organize(scope, { title: '周报' }))
    expect(await log.list(scope)).toEqual([{ ...original, title: '周报', archived: true }])
    await tx(() => log.organize(scope, { archived: false }))
    expect(await log.list(scope)).toEqual([{ ...original, title: '周报' }])
    expect(await log.snapshot(scope)).toEqual(before)
  })

  it('创建会话幂等，同一会话 ID 不能被其他用户或助手占用', async () => {
    expect(await tx(() => log.create(scope))).toEqual({ ok: true, created: false })
    expect(await tx(() => log.create(other))).toEqual({ ok: false, code: 'SCOPE_CONFLICT' })
    expect(await tx(() => log.create({ ...scope, assistantId: 'life' }))).toEqual({ ok: false, code: 'SCOPE_CONFLICT' })
  })

  it('消息按会话递增编号，重复投递返回原序号，复用 ID 改内容被拒绝', async () => {
    expect(await tx(() => log.append(user('m1', '明天下午帮我留一段时间写周报')))).toEqual({ ok: true, seq: 1, duplicate: false })
    expect(await tx(() => log.append({ ...user('a1', '你想留多长时间？'), role: 'assistant' }))).toEqual({ ok: true, seq: 2, duplicate: false })
    expect(await tx(() => log.append(user('m1', '明天下午帮我留一段时间写周报')))).toEqual({ ok: true, seq: 1, duplicate: true })
    expect(await tx(() => log.append(user('m1', '改了内容')))).toEqual({ ok: false, code: 'ID_REUSED' })
    expect(await tx(() => log.append(user('m2', '一小时')))).toEqual({ ok: true, seq: 3, duplicate: false })
    expect(await log.read({ scope, throughSeq: 3 })).toEqual({
      ok: true, historyRevision: 1, messages: [
        { seq: 1, role: 'user', content: '明天下午帮我留一段时间写周报' },
        { seq: 2, role: 'assistant', content: '你想留多长时间？' },
        { seq: 3, role: 'user', content: '一小时' },
      ],
    })
    expect(await log.read({ scope, afterSeq: 1, throughSeq: 2 })).toMatchObject({ messages: [{ seq: 2 }] })
  })

  it('拒绝空消息、超长消息、非法 ID 和未知角色', async () => {
    for (const bad of [
      user('m1', '   '), user('m1', 'x'.repeat(32_001)), user('bad id', 'hi'), { ...user('m1', 'hi'), role: 'system' as never },
    ]) {
      expect(await tx(() => log.append(bad))).toEqual({ ok: false, code: 'INVALID_MESSAGE' })
    }
    expect((await log.snapshot(scope))?.messages).toEqual([])
  })

  it('其他用户和助手看不到也写不进会话', async () => {
    await tx(() => log.append(user('m1', '私人内容')))
    for (const s of [other, { ...scope, assistantId: 'life' }]) {
      expect(await tx(() => log.append(user('m9', 'x', s)))).toEqual({ ok: false, code: 'NOT_FOUND' })
      expect(await tx(() => log.record(event('turn.started', {}, s)))).toEqual({ ok: false, code: 'NOT_FOUND' })
      expect(await log.read({ scope: s, throughSeq: 10 })).toEqual({ ok: false, code: 'NOT_FOUND' })
      expect(await log.snapshot(s)).toBeNull()
      expect(await log.events(s, 0)).toEqual({ ok: false, code: 'NOT_FOUND' })
    }
  })

  it('事件序号独立于消息序号，支持续读、分页与游标失效', async () => {
    await tx(() => log.append(user('m1', 'hi')))
    expect(await tx(() => log.record({ ...event('step.started', { title: '识别意图' }), taskId: 'task_1', stepId: 'step_1' })))
      .toEqual({ ok: true, seq: 1 })
    expect(await tx(() => log.record(event('step.completed', { summary: '已识别' })))).toEqual({ ok: true, seq: 2 })
    const all = await log.events(scope, 0)
    expect(all).toMatchObject({
      ok: true, lastSeq: 2, events: [
        { seq: 1, type: 'step.started', taskId: 'task_1', stepId: 'step_1', data: { title: '识别意图' } },
        { seq: 2, type: 'step.completed', data: { summary: '已识别' } },
      ],
    })
    if (all.ok) expect(all.events[1]).not.toHaveProperty('taskId')
    expect(await log.events(scope, 1)).toMatchObject({ events: [{ seq: 2 }] })
    expect(await log.events(scope, 0, 1)).toMatchObject({ events: [{ seq: 1 }] })
    expect(await log.events(scope, 5)).toEqual({ ok: false, code: 'CURSOR_INVALID' })
    expect(await log.snapshot(scope)).toMatchObject({ lastEventSeq: 2, messages: [{ seq: 1, content: 'hi' }] })
  })

  it('拒绝未知类型、非对象数据和超大事件', async () => {
    for (const bad of [
      event('unknown' as never), { ...event('step.started'), data: [] as never }, event('step.started', { blob: 'x'.repeat(17_000) }),
    ]) {
      expect(await tx(() => log.record(bad))).toEqual({ ok: false, code: 'INVALID_EVENT' })
    }
    expect(await log.events(scope, 0)).toMatchObject({ lastSeq: 0, events: [] })
  })

  it('必须在事务内写入，回滚后序号不被占用', async () => {
    await expect(log.append(user('m1', 'hi'))).rejects.toThrow(/TX_REQUIRED/)
    await expect(log.record(event('turn.started'))).rejects.toThrow(/TX_REQUIRED/)
    await expect(tx(async () => {
      await log.append(user('m1', 'hi'))
      await log.record(event('turn.started'))
      throw new Error('task update failed')
    })).rejects.toThrow('task update failed')
    expect(await tx(() => log.append(user('m1', 'hi')))).toEqual({ ok: true, seq: 1, duplicate: false })
    expect(await tx(() => log.record(event('turn.started')))).toEqual({ ok: true, seq: 1 })
  })

  it('并发写入同一会话时序号不重复', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => tx(() => log.append(user(`m${i}`, `第 ${i} 条`)))))
    expect(results.map(r => (r.ok ? r.seq : 0)).sort()).toEqual([1, 2, 3, 4, 5])
  })
})
