import { expect, test } from 'vitest'
import type { Runtime } from '@aria/assistant-core'
import { recipients } from './recipient.js'

test('助手默认固定实际路由，历史计数不改变指纹，地址、预算及路由改变使确认失效', async () => {
  const p = {
    id: 's',
    name: '团队',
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
  expect(a.recipient).toBe('https://example.org/… · 团队')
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

test('直连交接按提供方核对来源绑定，助手默认别名和同一配置下的其他模型只能原地切换', async () => {
  const profile = {
    id: 's',
    name: '工作入口',
    model: 'sample',
    format: 'openai' as const,
    baseUrl: 'https://example.org/v1',
    proxy: '',
    contextWindow: 8192,
    maxOutputTokens: 1024,
    apiKey: 'test-only',
  }
  const p = { ...profile, modelRouteId: 'route' }
  const runtime = {
    modelSettings: { list: async () => ({ profiles: [p], localModels: true, effective: { main: 's' }, revision: 42 }) },
    modelFor: () => ({ modelRouteId: 'route' }),
  } as unknown as Runtime
  const primary = crypto.randomUUID()
  const sibling = crypto.randomUUID()
  const resolve = recipients(runtime, async () => [
    {
      localId: 'work',
      version: primary,
      profile,
      models: [{ model: 'alternate', binding: sibling }],
    },
  ])
  const follow = { providerId: 'assistant', model: '' }
  const local = { providerId: 'local:work', model: 'sample', binding: 'local:' + primary }
  await expect(resolve('main', follow, 's')).rejects.toThrow('HANDOFF_RECIPIENT')
  await expect(
    resolve('main', { providerId: 'server:s', model: 'sample', binding: '["s","route"]' }, null),
  ).rejects.toThrow('HANDOFF_RECIPIENT')
  await expect(resolve('main', local, 'local:' + sibling)).rejects.toThrow('HANDOFF_RECIPIENT')
  await expect(resolve('main', local, local.binding)).rejects.toThrow('HANDOFF_RECIPIENT')
  expect((await resolve('main', local, 's')).change.id).toBe(local.binding)
  expect((await resolve('main', follow, local.binding)).change.id).toBe('s')
})
