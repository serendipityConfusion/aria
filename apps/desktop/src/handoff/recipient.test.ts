import { expect, test } from 'vitest'
import type { Runtime } from '@aria/assistant-core'
import { recipients } from './recipient.js'

test('助手默认固定实际路由，历史计数不改变指纹，地址、预算及路由改变使确认失效', async () => {
  const p = {
    id: 's',
    model: 'm',
    format: 'openai',
    baseUrl: 'https://example.org/a-private-path',
    modelRouteId: 'bound',
    contextWindow: 8192,
    maxOutputTokens: 1024,
    conversationCount: 1,
  }
  const runtime = {
    modelSettings: { list: async () => ({ profiles: [p], effective: { main: 's' }, revision: 42 }) },
    modelFor: () => ({ modelRouteId: 'route' }),
  } as unknown as Runtime
  const resolve = recipients(runtime, async () => [])
  const choice = { providerId: 'assistant', model: '' }
  const a = await resolve('main', choice)
  expect(a.change.id).toBe('s')
  expect(a.recipient).toBe('https://example.org/…')
  p.conversationCount++
  expect((await resolve('main', choice)).stamp).toBe(a.stamp)
  p.baseUrl = 'https://example.org/another-path'
  expect((await resolve('main', choice)).stamp).not.toBe(a.stamp)
  await expect(resolve('main', { providerId: 'server:s', model: 'm', binding: '["s","stale"]' })).rejects.toThrow(
    'HANDOFF_RECIPIENT',
  )
  p.format = 'codex'
  await expect(resolve('main', choice)).rejects.toThrow('HANDOFF_RECIPIENT')
})
