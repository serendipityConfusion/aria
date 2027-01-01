import { test, expect, type Page } from '@playwright/test'
import { localHost } from './local-host.js'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'

const controls = (page: Page) => {
  const effort = page.getByLabel('Model reasoning effort', { exact: true })
  return {
    button: (name: string) => page.getByRole('button', { name, exact: true }),
    effort,
    options: () => effort.locator('option').evaluateAll((items) => items.map((item) => item.getAttribute('value'))),
    levels: () =>
      page.locator('.effort-grid input').evaluateAll((items) => items.map((item) => item.getAttribute('value'))),
  }
}

test('入口目录、动态档位、手动覆盖和失效设置按模型保存，刷新后可恢复自动识别', async ({ page }, info) => {
  const host = await localHost(page)
  const { button, effort, options, levels } = controls(page)
  let reads = 0
  await page.exposeFunction('modelFixture', (p: { operation: string }) => {
    expect(p.operation).toBe('list')
    reads++
    return {
      data: [
        {
          id: 'deepseek-flash',
          reasoning: { supported_efforts: reads === 1 ? ['high', 'low'] : ['low'] },
          note: 'private-provider-data',
        },
        { id: 'switch', capabilities: { reasoning: { supported: true, toggle: true } } },
        { id: 'no-effort', reasoning: false },
      ],
    }
  })
  try {
    await page.goto('http://localhost/?page=models')
    await button('新增模型').click()
    await button('DeepSeek').click()
    await page.getByLabel('默认模型', { exact: true }).fill('deepseek-flash')
    await page.getByLabel('API Key', { exact: true }).fill('fake-key')
    await page.locator('.model-advanced > summary').click()
    expect(await options()).toEqual(['', 'none', 'low', 'high', 'max'])
    await effort.selectOption('max')
    await button('获取模型').click()
    const catalog = page.getByLabel('管理可用模型')
    await expect(catalog).toHaveValue('deepseek-flash')
    await expect(effort).toHaveValue('max')
    await expect(page.locator('.catalog-reasoning [role=alert]')).toContainText('原强度 max')
    await button('自定义档位').click()
    await button('最高 · max').click()
    await expect(page.locator('.catalog-reasoning [role=alert]')).toHaveCount(0)
    expect(await options()).toEqual(['', 'low', 'high', 'max'])
    await button('获取模型').click()
    await expect(page.locator('.model-catalog [role=status]')).toContainText('新增 0')
    expect(await options()).toEqual(['', 'low', 'high', 'max'])
    await page.locator('.catalog-reasoning').screenshot({ path: info.outputPath('manual.png') })
    await catalog.selectOption('switch')
    expect(await options()).toEqual(['', 'none', 'on'])
    await effort.selectOption('on')
    await catalog.selectOption('no-effort')
    await expect(effort).toHaveCount(0)
    await button('保存到本地').click()
    await expect(button('编辑本机模型 DeepSeek')).toBeVisible()
    const data = await host.request({ url: 'drafts', method: 'GET', assistant: 'main' })
    expect(JSON.stringify(data)).not.toContain('private-provider-data')
    await page.reload()
    await button('本机使用 DeepSeek').click()
    await expect(page.locator('.effort-options')).toBeVisible()
    expect(await levels()).toEqual(['', 'low', 'high', 'max'])
    await page.locator('[data-model="switch"]').click()
    expect(await levels()).toEqual(['', 'none', 'on'])
    await page.locator('[data-model="no-effort"]').click()
    await expect(page.locator('.effort-options')).toHaveCount(0)
    await button('关闭模型选择').click()
    await button('编辑本机模型 DeepSeek').click()
    await page.locator('.model-advanced > summary').click()
    await button('自定义档位').click()
    await button('恢复自动识别').click()
    await expect(effort).toHaveValue('max')
    await expect(page.locator('.catalog-reasoning [role=alert]')).toContainText('原强度 max')
    await catalog.selectOption('switch')
    await button('检查 deepseek-flash').click()
    await expect(catalog).toHaveValue('deepseek-flash')
    await effort.selectOption('')
    expect(await options()).toEqual(['', 'low'])
    await page.getByLabel('API 根地址').fill('https://api.deepseek.com/v1/')
    expect(await options()).toEqual(['', 'low'])
    await page.getByLabel('API Key', { exact: true }).fill('another-account')
    expect(await options()).toEqual(['', 'none', 'low', 'high', 'max'])
    await page.getByLabel('API 根地址').fill('https://example.test/v1')
    expect(await options()).toEqual(['', 'custom'])
    await expect(catalog).toHaveCount(0)
    expect(reads).toBe(2)
  } finally {
    await host.close()
  }
})

test('桌面直连按实际服务生成参数，临时关闭不会继承默认档位或泄露到同名网关', async ({ page }, info) => {
  const host = await localHost(page)
  const { button, levels } = controls(page)
  const sent: { service: string; body: Record<string, unknown> }[] = []
  await page.exposeFunction(
    'modelFixture',
    (p: { baseUrl: string }, body: { tools?: { function: { name: string } }[] }) => {
      sent.push({ service: p.baseUrl, body })
      const intent = body.tools?.[0]?.function.name === 'aria_intent'
      const fn = intent
        ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
        : { name: 'aria_finish', arguments: JSON.stringify({ text: '完成请求' }) }
      return {
        choices: [
          { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      }
    },
  )
  try {
    for (const [name, baseUrl, model] of [
      ['直连', 'https://api.deepseek.com/v1', 'deepseek-flash'],
      ['兼容', 'https://mock.example.test/v1', 'deepseek-flash'],
      ['路由', 'https://openrouter.ai/api/v1', 'deepseek/deepseek-v4-flash'],
    ] as const) {
      await host.request({
        method: 'POST',
        url: 'drafts',
        assistant: 'main',
        body: draftFixture({
          profile: {
            name,
            model,
            format: 'openai',
            baseUrl,
            apiKey: 'fixture',
            contextWindow: 8192,
            maxOutputTokens: 2048,
            ...(name === '直连' && { reasoningEffort: 'max' }),
          },
        }),
      })
    }
    await page.setViewportSize({ width: 360, height: 660 })
    await page.goto('http://localhost/')
    const choose = async (name: string) => {
      await button('选择会话模型').click()
      await page
        .locator('.picker-list')
        .getByRole('button', { name: new RegExp(' · 本机 · ' + name + ' · ') })
        .click()
    }
    const send = async (text: string, model = 'deepseek-flash') => {
      const before = sent.length
      const field = page.locator('.composer textarea')
      await expect(page.locator('.provider-picker')).toBeHidden()
      await expect(button('选择会话模型')).toContainText(model)
      await expect(field).toBeEditable()
      await field.fill(text)
      await expect(field).toHaveValue(text)
      const answers = page.locator('.answer:not(.streaming)')
      const count = await answers.count()
      await button('发送').click({ timeout: 5000 })
      await expect(answers).toHaveCount(count + 1, { timeout: 12000 })
      await expect(answers.last()).toContainText('完成请求')
      await expect.poll(() => sent.length).toBe(before + 2)
      await expect(button('选择会话模型')).toBeEnabled()
      return sent.slice(before).map((r) => r.body)
    }
    await choose('兼容')
    expect(await levels()).toEqual([''])
    await expect(button('自定义…')).toBeVisible()
    await button('关闭模型选择').click()
    await choose('路由')
    expect(await levels()).toEqual(['', 'none', 'high', 'xhigh'])
    await button('关闭模型选择').click()
    await choose('直连')
    expect(await levels()).toEqual(['', 'none', 'low', 'high', 'max'])
    await expect(page.locator('.effort-grid')).toContainText('默认 · 最高')
    await page.locator('.effort-grid input[value=none]').check()
    await page.locator('.provider-picker').screenshot({ path: info.outputPath('picker.png') })
    await button('选用模型').click()
    for (const body of await send('帮我整理旅行计划')) {
      expect(body.thinking).toEqual({ type: 'disabled' })
      expect(body).not.toHaveProperty('reasoning_effort')
    }
    await button('选择会话模型').click()
    await page.locator('.effort-grid input[value=""]').check()
    await button('确认切换').click()
    for (const body of await send('接着整理计划')) {
      expect(body.thinking).toEqual({ type: 'enabled' })
      expect(body.reasoning_effort).toBe('max')
    }
    expect(sent.every((r) => r.service === 'https://api.deepseek.com/v1')).toBeTruthy()
    await choose('路由')
    await page.locator('.effort-grid input[value=xhigh]').check()
    await button('原地切换').click()
    await button('确认原地切换').click()
    for (const body of await send('补充路线安排', 'deepseek/deepseek-v4-flash')) {
      expect(body.reasoning).toEqual({ effort: 'xhigh' })
      expect(body).not.toHaveProperty('thinking')
      expect(body).not.toHaveProperty('reasoning_effort')
    }
    expect(sent.at(-1)?.service).toBe('https://openrouter.ai/api/v1')
    await choose('兼容')
    await button('原地切换').click()
    await button('确认原地切换').click()
    for (const body of await send('汇总交通方式')) {
      expect(body).not.toHaveProperty('reasoning')
      expect(body).not.toHaveProperty('thinking')
      expect(body).not.toHaveProperty('reasoning_effort')
    }
    expect(sent.at(-1)?.service).toBe('https://mock.example.test/v1')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  } finally {
    await host.close()
  }
})

test('Claude 开关模式会提示输出上限，连接测试为思考和正文分别预留空间', async ({ page }) => {
  const host = await localHost(page)
  const { button, effort, options } = controls(page)
  const sent: unknown[] = []
  await page.exposeFunction('modelFixture', (_profile: unknown, body: unknown) => {
    sent.push(body)
    return { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' }
  })
  try {
    await page.goto('http://localhost/?page=models')
    await button('新增模型').click()
    await button('Anthropic').click()
    await page.getByLabel('默认模型', { exact: true }).fill('claude-haiku-4-5')
    await page.getByLabel('API Key', { exact: true }).fill('fixture')
    await page.locator('.model-advanced > summary').click()
    expect(await options()).toEqual(['', 'none', 'on'])
    await effort.selectOption('on')
    const max = page.getByLabel('最大输出 tokens')
    await max.fill('1024')
    await expect(page.locator('.catalog-reasoning [role=alert]')).toContainText('超过 1024')
    await max.fill('2048')
    await expect(page.locator('.catalog-reasoning [role=alert]')).toHaveCount(0)
    await button('保存到本地').click()
    await button('本机测试 Anthropic').click()
    await expect(page.getByText('Anthropic · 本机直连正常')).toBeVisible()
    expect(sent).toMatchObject([{ max_tokens: 1056, thinking: { type: 'enabled', budget_tokens: 1024 } }])
  } finally {
    await host.close()
  }
})
