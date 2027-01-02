import { test, expect } from 'vitest'
import { advertisedReasoning, effortFields, effortIssue, reasoningFor, validReasoning } from '@aria/contracts/reasoning'
import { openAIProvider, anthropicProvider, responsesProvider } from './provider.js'
import { Models } from './models.js'
import { Database } from '../../../platform/db.js'

const deep = { baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-flash', format: 'openai' }
const router = 'https://openrouter.ai/api/v1'
const custom = 'https://gateway.test/v1'
const levels = (baseUrl: string, model: string, format = 'openai') => reasoningFor({ baseUrl, model, format }).levels

test('目录按完整入口、协议和模型解析，别名和其他网关不会继承官方能力', () => {
  expect(reasoningFor(deep)).toEqual({
    source: 'catalog',
    levels: ['none', 'low', 'high', 'max'],
    defaultEffort: 'high',
  })
  for (const baseUrl of [
    custom,
    'https://api.deepseek.com/mirror',
    'https://api.deepseek.com.bad.test/v1',
    'http://api.deepseek.com/v1',
  ]) {
    expect(reasoningFor({ ...deep, baseUrl }).source).toBe('unknown')
  }
  expect(reasoningFor({ ...deep, format: 'anthropic' }).source).toBe('unknown')
  expect(reasoningFor({ ...deep, model: 'my-deepseek-flash' }).source).toBe('unknown')
  expect(levels(router, 'deepseek/deepseek-v4-flash')).toEqual(['none', 'high', 'xhigh'])
  expect(levels('https://api.openai.com/v1', 'gpt-4.1-mini')).toEqual([])
  expect(levels('https://api.openai.com/v1', 'gpt-4.1-mini-2025-04-14')).toEqual([])
  expect(reasoningFor({ ...deep, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini-2099-01-01' }).source).toBe(
    'unknown',
  )
  expect(levels('https://api.openai.com/v1', 'gpt-5.4-pro', 'openai-responses')).toEqual(['medium', 'high', 'xhigh'])
  expect(levels('https://api.anthropic.com/v1', 'claude-sonnet-4-6', 'anthropic')).not.toContain('xhigh')
  expect(levels('https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro')).toEqual([
    'low',
    'medium',
    'high',
  ])
})

test('显式覆盖优先，空数组代表不可调节，恢复后保留原始列表', () => {
  const provider = { levels: ['low', 'medium'] as ('low' | 'medium')[], defaultEffort: 'medium' as const }
  const auto = { ...deep, reasoning: { provider } }
  expect(reasoningFor(auto)).toEqual({ source: 'provider', ...provider })
  expect(reasoningFor({ ...deep, reasoning: { provider, override: ['max'] } })).toEqual({
    source: 'manual',
    levels: ['max'],
  })
  expect(reasoningFor({ ...deep, reasoning: { provider, override: [] } })).toEqual({ source: 'manual', levels: [] })
  expect(reasoningFor(auto).levels).toEqual(['low', 'medium'])
  expect(reasoningFor({ ...deep, reasoning: { provider: { levels: [] } } }).levels).toEqual([])
})

test('仅采用可信的能力字段，不带出任意网关数据和错误档位', () => {
  const read = (v: unknown) => advertisedReasoning(v, 'openai', custom)
  expect(read({ id: 'unknown', reasoning: true, supported_parameters: ['reasoning'] })).toBeUndefined()
  expect(read({ reasoning: false })).toEqual({ levels: [] })
  expect(read({ capabilities: { reasoning: { supported: true, toggle: true } } })).toEqual({ levels: ['none', 'on'] })
  expect(read({ capabilities: { reasoning: { efforts: ['high', 'low', 'on'] } } })).toEqual({
    levels: ['none', 'low', 'high'],
  })
  expect(read({ reasoning: { efforts: ['none', 'on'] } })).toEqual({ levels: ['none', 'on'] })
  expect(read({ supported_reasoning_efforts: ['unknown', null, 1] })).toBeUndefined()
  expect(
    read({
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'hidden' }, { reasoningEffort: 'high' }],
      defaultReasoningEffort: 'high',
    }),
  ).toEqual({ levels: ['low', 'high'], defaultEffort: 'high' })
  expect(
    read({
      supported_reasoning_levels: [{ effort: 'max' }, 'low', 'max', 'private'],
      default_reasoning_level: 'bogus',
    }),
  ).toEqual({ levels: ['low', 'max'] })
  expect(read({ reasoning: { supported_efforts: null } })).toBeUndefined()
  for (const bad of [
    {},
    { provider: { levels: ['ultra'] } },
    { provider: { levels: ['low'], defaultEffort: 'max' } },
    { override: ['high', 'high'] },
    { provider: { levels: ['high'], body: {} } },
    { override: [1] },
  ])
    expect(validReasoning('openai', bad)).toBe(false)
  expect(validReasoning('anthropic', { override: ['minimal'] })).toBe(false)
  expect(validReasoning('openai', { override: ['none', 'on', 'low'] })).toBe(false)
  expect(validReasoning('openai', { provider: { levels: ['none', 'on'], thinking: 'budget' } })).toBe(false)
})

test('OpenRouter 解析必选、可关闭、仅开关和不限制档位的模型', () => {
  const read = (reasoning: object) => advertisedReasoning({ reasoning }, 'openai', router)
  expect(read({ supported_efforts: ['high', 'none', 'low'], mandatory: true, default_effort: 'high' })).toEqual({
    levels: ['low', 'high'],
    defaultEffort: 'high',
  })
  expect(read({ mandatory: false, default_enabled: false })).toEqual({ levels: ['none', 'on'], defaultEffort: 'none' })
  expect(read({ mandatory: true })).toEqual({ levels: [] })
  expect(read({ supported_efforts: null, mandatory: true })?.levels).toEqual([
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ])
  expect(read({ supported_efforts: [], mandatory: false })?.levels).toEqual(['none', 'on'])
})

test('Anthropic 从逐档能力和 thinking 类型读取支持信息', () => {
  const yes = { supported: true }
  const no = { supported: false }
  const read = (effort: object, disabled = yes) =>
    advertisedReasoning(
      {
        capabilities: {
          effort,
          thinking: { supported: true, types: { adaptive: no, enabled: yes, disabled } },
        },
      },
      'anthropic',
      custom,
    )
  expect(read({ ...yes, low: yes, high: yes, xhigh: null, max: no })).toEqual({
    levels: ['none', 'low', 'high'],
    thinking: 'budget',
  })
  expect(read(no)).toEqual({ levels: ['none', 'on'], thinking: 'budget' })
  expect(read(no, no)?.levels).toEqual([])
  expect(read({ ...yes, high: yes }, no)?.levels).toEqual(['high'])
  expect(effortFields('anthropic', 'on', custom, read(no))).toEqual({
    thinking: { type: 'enabled', budget_tokens: 1024 },
  })
  expect(effortIssue(read(no)!, 'on', 1024)).toBe('budget')
  expect(effortIssue(read(no)!, 'on', 1025)).toBeUndefined()
  expect(effortIssue(read(no)!, 'none', 512)).toBeUndefined()
  expect(() => effortFields('anthropic', 'on', custom, read(no), 1024)).toThrow('INVALID_MODEL_CONFIG')
})

test('短请求预留 Claude 的思考预算，文件选读仍遵守最大输出和临时关闭设置', async () => {
  const db = new Database({
    base: { query: async () => ({ rows: [], affectedRows: 1 }) },
    begin: async () => {
      throw Error('Unexpected transaction')
    },
    exec: async () => {},
    close: async () => {},
  })
  const sent: unknown[] = []
  const provider = anthropicProvider('fixture', 'claude-haiku-4-5', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return Response.json(
      body.tools
        ? {
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', name: 'aria_select_files', input: { indices: [] }, id: 'call' }],
          }
        : { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }] },
    )
  })
  const models = new Models(db, { ...provider, reasoningEffort: 'on', maxOutputTokens: 1300 })
  expect(await models.probe()).toEqual({ ok: true })
  const input = {
    ref: { userId: 'owner', assistantId: 'main', conversationId: 'c', profileId: 'anthropic' },
    signal: new AbortController().signal,
    taskId: 't',
    stepId: 's',
    seq: 1,
    query: '查找',
    search: { callId: 'r', attempt: 1 },
    files: [],
    read: [],
  }
  await models.selectFiles(input)
  await models.selectFiles({ ...input, reasoningEffort: 'none' })
  const thinking = { type: 'enabled', budget_tokens: 1024 }
  expect(sent).toMatchObject([
    { max_tokens: 1152, thinking },
    { max_tokens: 1300, thinking, tool_choice: { type: 'auto' } },
    { max_tokens: 512, thinking: { type: 'disabled' }, tool_choice: { type: 'any' } },
  ])
})

test('传输适配器区分默认、关闭与显式档位，拒绝错误档位时不调用网络', async () => {
  const sent: Record<string, unknown>[] = []
  const transport: typeof fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)))
    return Response.json({}, { status: 400 })
  }
  const call = async (
    provider: ReturnType<typeof openAIProvider>,
    effort?: 'high' | 'none' | 'on' | 'max' | 'medium',
  ) => {
    const before = sent.length
    await expect(
      provider.request('decision', [], 4096, new AbortController().signal, [], undefined, effort),
    ).rejects.toBeDefined()
    return sent[before]
  }
  const native = openAIProvider('fixture', deep.model, transport, deep.baseUrl)
  const regular = await call(native)
  expect(regular).toBeDefined()
  expect(regular).not.toHaveProperty('thinking')
  expect(regular).not.toHaveProperty('reasoning_effort')
  expect(await call(native, 'none')).toEqual({ ...regular, thinking: { type: 'disabled' } })
  expect(await call(native, 'max')).toEqual({ ...regular, thinking: { type: 'enabled' }, reasoning_effort: 'max' })
  expect(await call(native, 'medium')).toBeUndefined()
  const responses = responsesProvider('fixture', deep.model, transport, deep.baseUrl)
  expect((await call(responses, 'none'))?.reasoning).toEqual({ effort: 'none' })
  expect((await call(responses, 'max'))?.reasoning).toEqual({ effort: 'max' })
  const official = responsesProvider('fixture', 'gpt-5.4', transport)
  expect((await call(official, 'high'))?.reasoning).toEqual({ effort: 'high', summary: 'auto' })
  expect((await call(official, 'none'))?.reasoning).toEqual({ effort: 'none' })
  expect((await call(official))?.reasoning).toBeUndefined()
  const baseUrl = 'https://api.openai.com/v1'
  const unknown = reasoningFor({ format: 'openai-responses', model: 'unknown-model', baseUrl })
  expect(effortFields('openai-responses', 'high', baseUrl, unknown)).toEqual({ reasoning: { effort: 'high' } })
  const gateway = responsesProvider('fixture', 'gpt-5.4', transport, custom)
  expect((await call(gateway, 'high'))?.reasoning).toEqual({ effort: 'high' })
  expect(await call(openAIProvider('fixture', deep.model, transport, custom), 'medium')).toMatchObject({
    reasoning_effort: 'medium',
  })
  for (const factory of [openAIProvider, responsesProvider]) {
    const p = factory('fixture', 'deepseek/deepseek-v4-flash', transport, router)
    expect(await call(p, 'none')).toMatchObject({ reasoning: { enabled: false } })
    expect(await call(p, 'high')).toMatchObject({ reasoning: { effort: 'high' } })
    expect(await call(p, 'max')).toBeUndefined()
  }
  const anthropic = anthropicProvider('fixture', 'claude-haiku-4-5', transport)
  expect(await call(anthropic, 'on')).toMatchObject({
    thinking: { type: 'enabled', budget_tokens: 1024 },
    tool_choice: { type: 'auto' },
  })
  expect(await call(anthropic, 'none')).toMatchObject({ thinking: { type: 'disabled' } })
  expect(await call(anthropic, 'high')).toBeUndefined()
  const count = sent.length
  await expect(
    anthropic.request('decision', [], 1024, new AbortController().signal, [], undefined, 'on'),
  ).rejects.toBeDefined()
  expect(sent).toHaveLength(count)
})
