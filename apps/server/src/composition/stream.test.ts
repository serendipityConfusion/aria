import { randomUUID } from 'node:crypto'
import { test, expect } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider, openAIProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner } from '@aria/assistant-core'
import type { AnswerPreview } from '@aria/contracts'

test('流中途订阅只收本会话最新内容，停止后丢弃片段，取消请求并能继续对话', async () => {
  const db = await testDatabase()
  let started = false
  const runtime = await createRuntime(
    db,
    {
      ...demoProvider,
      async request(p, m, max, signal, tools, preview) {
        if (p !== 'decision' || started) return demoProvider.request(p, m, max, signal, tools)
        started = true
        preview?.('私人预览')
        return new Promise((_, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              preview?.('迟到内容')
              reject(signal.reason)
            },
            { once: true },
          ),
        )
      },
    },
    '../../plugins',
  )
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  const seen: (AnswerPreview | null)[] = [],
    other: (AnswerPreview | null)[] = []
  try {
    await runtime.commands.submit(scope, randomUUID(), '为什么天空是蓝色的')
    await expect.poll(() => started).toBe(true)
    const end = runtime.queries.subscribePreview(scope, (p) => seen.push(p))
    const endOther = runtime.queries.subscribePreview({ ...scope, assistantId: 'life' }, (p) => other.push(p))
    expect(seen.at(-1)?.text).toBe('私人预览')
    expect(other.filter(Boolean)).toHaveLength(0)
    expect(JSON.stringify(await runtime.queries.snapshot(scope))).not.toContain('私人预览')
    await runtime.commands.submit(scope, randomUUID(), '/stop')
    await runtime.idle()
    const cancelled = await runtime.queries.snapshot(scope)
    expect(cancelled.task?.status).toBe('cancelled')
    expect(seen.at(-1)).toBeNull()
    expect(JSON.stringify(seen)).not.toContain('迟到内容')
    expect(cancelled.messages).toHaveLength(1)
    expect((await runtime.log.search(scope)).at(-1)?.status).toBe('cancelled')
    end()
    endOther()
    await runtime.commands.submit(scope, randomUUID(), '为什么天空是蓝色的')
    await runtime.idle()
    const next = await runtime.queries.snapshot(scope)
    expect(next.messages.at(-1)?.content).toContain('瑞利散射')
    expect(JSON.stringify(next)).not.toContain('私人预览')
  } finally {
    await runtime.stop()
    await db.close()
  }
})
test('格式错误重试前清除草稿，历史和活动中没有失败的内容', async () => {
  const db = await testDatabase()
  let attempts = 0
  const runtime = await createRuntime(
    db,
    {
      ...demoProvider,
      async request(p, m, max, signal, tools, preview) {
        if (p !== 'decision') return demoProvider.request(p, m, max, signal, tools)
        if (++attempts === 1) {
          preview?.('失败草稿')
          const invalid = openAIProvider('test', 'mock', async () =>
            Response.json({ choices: [{ finish_reason: 'stop', message: { content: '失败草稿' } }] }),
          )
          return invalid.request(p, m, max, signal, tools)
        }
        preview?.('完成')
        return { kind: 'finish', text: '完成回复' }
      },
    },
    '../../plugins',
  )
  const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
  const seen: (string | null)[] = []
  const unsubscribe = runtime.queries.subscribePreview(scope, (p) => seen.push(p?.text ?? null))
  try {
    await runtime.commands.submit(scope, randomUUID(), '你好')
    await runtime.idle()
    expect(seen).toEqual(['失败草稿', null, '完成', null])
    const snapshot = await runtime.queries.snapshot(scope)
    expect(snapshot.messages.map((m) => m.content)).toEqual(['你好', '完成回复'])
    const log = await runtime.log.search(scope)
    expect(log.find((row) => row.status === 'failed')).toMatchObject({
      errorCode: 'INVALID_RESPONSE',
      responseIssue: 'missing',
    })
    expect(JSON.stringify([snapshot, log])).not.toContain('失败草稿')
  } finally {
    unsubscribe()
    await runtime.stop()
    await db.close()
  }
})
