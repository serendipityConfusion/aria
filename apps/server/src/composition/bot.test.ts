import { afterEach, beforeEach, expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { BotAdapter } from '../modules/channels/internal/bot.js'
import type { BotChannel } from '../modules/channels/contract/index.js'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'
import type { Scope } from '@aria/assistant-core/platform/scope'
import type { Database } from '@aria/assistant-core/platform/db'
const peer = { platform: 'fixture', user: 'external', chat: 'private' }
let db: Database, r: Runtime, scope: Scope, bot: BotChannel, bound: boolean
beforeEach(async () => {
  db = await testDatabase()
  r = await createRuntime(db, demoProvider, '../../plugins', ['writing', 'calendar'], {
    receiptKey: Buffer.alloc(32, 1),
    bindings: ['calendar.create', 'calendar.free_busy'],
    calendarTransport: {
      async calendar(q) {
        if (q.mode !== 'probe') throw Error('NO_WRITE')
        return { code: 'FREE', start: q.params.start }
      },
    },
  })
  await r.start()
  scope = { ...owner, conversationId: await r.commands.create(owner) }
  bound = true
  bot = new BotAdapter(r.commands, r.queries, async (p) =>
    bound && p.platform === peer.platform && p.user === peer.user && p.chat === peer.chat ? scope : null,
  )
})
afterEach(async () => {
  await r.stop()
  await db.close()
})
test('机器人复用会话，消息去重，按事件序号补发追问和最终回复', async () => {
  const a = { messageId: 'ext-1', text: '帮我润色邮件' }
  const ab = new AbortController()
  const stream = bot.updates(peer, 0, ab.signal)
  const next = stream.next()
  await bot.receive(peer, a)
  await bot.receive(peer, a)
  await r.idle()
  const prompt = (await next).value!
  expect(prompt.kind).toBe('message')
  expect(prompt.text).toContain('邮件原文')
  expect((await r.queries.snapshot(scope)).messages).toHaveLength(2)
  await stream.return(undefined)
  await bot.receive(peer, { messageId: 'ext-2', text: '邮件：赶紧安排讨论' })
  await r.idle()
  const replay = bot.updates(peer, prompt.seq, ab.signal)
  const final = (await replay.next()).value!
  expect(final.seq).toBeGreaterThan(prompt.seq)
  expect(final.text).toContain('烦请您尽快安排讨论')
  ab.abort()
  expect((await replay.next()).done).toBe(true)
})
test('未绑定、身份伪造、确认参数和已撤销订阅均被拒绝', async () => {
  const a = { messageId: 'm', text: '确定' }
  await expect(bot.receive({ ...peer, user: 'other' }, a)).rejects.toThrow('FORBIDDEN')
  await expect(bot.receive(peer, { ...a, actionId: 'x', choice: 'confirm' } as typeof a)).rejects.toThrow(
    'INVALID_MESSAGE',
  )
  const stream = bot.updates(peer, 0, new AbortController().signal)
  const item = stream.next()
  await bot.receive(peer, { ...a, text: '帮我润色邮件' })
  await item
  bound = false
  await expect(stream.next()).rejects.toThrow('FORBIDDEN')
})
test('机器人只提示回网页确认，不将日历目标、调用信息和按钮发给平台', async () => {
  await db
    .sql()
    .query("UPDATE access_policies SET device_id='mac',name='电脑',calendar=$1,calendar_bound=true", [
      JSON.stringify({ id: 'a'.repeat(32), alias: '私人日历' }),
    ])
  await bot.receive(peer, { messageId: 'cal', text: '明天下午两点安排一小时写周报' })
  await r.idle()
  const stream = bot.updates(peer, 0, new AbortController().signal)
  const item = (await stream.next()).value!
  expect(item.kind).toBe('web')
  expect(item.text).toContain('网页')
  expect(JSON.stringify(item)).not.toMatch(/私人日历|写周报|callId|revision/)
  await stream.return(undefined)
  expect((await r.queries.snapshot(scope)).task?.status).toBe('waiting_confirmation')
})
