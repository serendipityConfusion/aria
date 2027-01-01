import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { exportModel, importModel } from '../packages/ui/src/model-manager/transfer.js'
import { localHost } from './local-host.js'

const config = {
  name: '测试模型',
  format: 'openai-responses' as const,
  model: 'sample',
  baseUrl: 'https://example.invalid/coding/v1',
  contextWindow: 8192,
  maxOutputTokens: 1024,
}

test('配置传输只含六个字段，拒绝旧格式、凭据、无效地址和预算', () => {
  for (const format of ['openai', 'openai-responses', 'anthropic'] as const) {
    const profile = {
      ...config,
      format,
      apiKey: 'secret123',
      proxy: 'https://proxy.invalid',
      proxyAuth: 'auth',
      id: randomUUID(),
    }
    const text = exportModel(profile)
    expect(JSON.parse(text)).toEqual({ ...config, format })
    expect(importModel(text)).toEqual({ ...config, format, apiKey: '', proxy: '' })
    expect(() => exportModel({ ...profile, baseUrl: config.baseUrl + '/secret123' })).toThrow()
  }
  for (const extra of [
    { format: 'codex' },
    { format: 'toString' },
    { apiKey: 'secret' },
    { id: randomUUID() },
    { proxyAuth: 'hidden' },
    { model: 1 },
    { name: '' },
    { baseUrl: 'https://user:pass@example.invalid/v1' },
    { baseUrl: 'https://example.invalid/v1?key=secret' },
    { baseUrl: 'https://example.invalid/#token' },
    { baseUrl: 'file:///tmp/model' },
    { baseUrl: 'invalid' },
    { contextWindow: 1024 },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 1.5 },
  ])
    expect(() => importModel(JSON.stringify({ ...config, ...extra }))).toThrow()
  for (const text of ['null', '[]', '{}', 'not json']) expect(() => importModel(text)).toThrow()
})

test('桌面模型配置手动预览、取消、确认和导出，保留原绑定且不发布', async ({ page }) => {
  const host = await localHost(page)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const writes = () => host.calls.filter((c) => c.url === 'drafts' && c.method === 'POST')
  const preview = async (text: string) => {
    await button('导入配置').click()
    await page.getByLabel('粘贴模型配置').fill(text)
    await button('预览配置').click()
  }
  try {
    await page.goto('http://localhost/?page=models')
    await preview(JSON.stringify({ ...config, apiKey: 'never-accept' }))
    await expect(page.locator('.model-manager [role=alert]')).toContainText('配置')
    await button('取消导入').click()
    await preview(JSON.stringify(config))
    await expect(page.getByLabel('API 根地址')).toHaveValue(config.baseUrl)
    await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('')
    await button('取消编辑').click()
    expect(writes()).toEqual([])
    await preview(JSON.stringify(config))
    await page.locator('.model-advanced summary').click()
    const timeout = page.getByLabel('模型请求超时（秒）')
    await expect(timeout).toHaveValue('180')
    await timeout.fill('300')
    await page.getByLabel('API Key', { exact: true }).fill('must-stay-local')
    await button('保存到本地').click()
    await expect(page.locator('.local-draft')).toHaveCount(1)
    await expect(page.locator('.publish-model')).toHaveCount(0)
    await button('导出配置 测试模型').click()
    const value = await page.getByLabel('无密钥模型配置').inputValue()
    expect(JSON.parse(value)).toEqual(config)
    await button('关闭导出').click()
    await preview(value)
    await button('保存到本地').click()
    await expect(page.locator('.model-manager [role=alert]')).toContainText('同名')
    expect(writes()).toHaveLength(1)
    await page.getByLabel('提供方名称').fill('新入口')
    await button('保存到本地').click()
    await expect(page.locator('.local-draft')).toHaveCount(2)
    const [first, second] = writes().map(
      (c) => (c.body as { next: { localId: string; binding: string; profile: unknown } }).next,
    )
    expect(second?.localId).not.toBe(first?.localId)
    expect(second?.binding).not.toBe(first?.binding)
    expect(second?.profile).toMatchObject({ ...config, name: '新入口', apiKey: '', proxy: '' })
    expect(JSON.stringify(second)).not.toContain('must-stay-local')
    expect(host.calls.filter((c) => c.method === 'POST' && /^(models|agent\/send|conversations)/.test(c.url))).toEqual(
      [],
    )
    await host.restart()
    await page.reload()
    await expect(page.locator('.local-draft')).toHaveCount(2)
    await button('编辑本机模型 测试模型').click()
    await expect(timeout).toHaveValue('300')
  } finally {
    await host.close()
  }
})

test('窄屏上下文档位支持精确值，切换时保留输出预算，重开和导出使用原值', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const host = await localHost(page)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  try {
    await page.goto('http://localhost/?page=models')
    await button('导入配置').click()
    await page.getByLabel('粘贴模型配置').fill(JSON.stringify({ ...config, contextWindow: 128000 }))
    await button('预览配置').click()
    await page.locator('.model-advanced summary').click()
    const input = page.getByLabel('上下文窗口 (tokens)')
    const output = page.getByLabel('最大输出 tokens')
    const group = page.getByRole('group', { name: '常用上下文窗口' })
    await expect(input).toHaveValue('128000')
    await expect(group.locator('[aria-pressed=true]')).toHaveCount(0)
    expect(await group.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true)
    await button('128K').click()
    await expect(input).toHaveValue('131072')
    await button('1M').click()
    await expect(button('1M')).toHaveAttribute('aria-pressed', 'true')
    await expect(input).toHaveValue('1000000')
    await expect(input).toHaveAccessibleDescription(/998,976/)
    await output.fill('32768')
    await button('32K').click()
    await expect(output).toHaveValue('32768')
    await expect(page.locator('.context-budget [role=alert]')).toContainText('最大输出必须小于')
    await input.fill('1048576')
    await expect(group.locator('[aria-pressed=true]')).toHaveCount(0)
    await button('保存到本地').click()
    await expect(page.locator('.local-draft data[title="1,048,576 tokens"]')).toHaveText('1M')
    await button('导出配置 测试模型').click()
    expect(JSON.parse(await page.getByLabel('无密钥模型配置').inputValue())).toMatchObject({
      contextWindow: 1048576,
      maxOutputTokens: 32768,
    })
    await button('关闭导出').click()
    await button('编辑本机模型 测试模型').click()
    await expect(input).toHaveValue('1048576')
  } finally {
    await host.close()
  }
})

test('设置概览进入模型预设，取消不保存，切换清空密钥，温度零传入实际测试请求', async ({ page }) => {
  const host = await localHost(page)
  const requests: unknown[] = []
  try {
    await page.exposeFunction('modelFixture', (_: unknown, body: unknown) => {
      requests.push(body)
      return { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }
    })
    await page.setViewportSize({ width: 320, height: 740 })
    await page.goto('http://localhost/?page=settings')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.locator('.settings-home').getByRole('button', { name: /^模型/ }).click()
    const dialog = page.getByRole('dialog', { name: '新增模型', exact: true })
    const key = page.getByLabel('API Key', { exact: true })
    for (const cancel of ['Escape', '取消编辑']) {
      await button('新增模型').click()
      await expect(dialog).toBeVisible()
      await expect(key).toHaveValue('')
      await key.fill('unsaved')
      await page.mouse.click(2, 2)
      await expect(dialog).toBeVisible()
      if (cancel === 'Escape') await page.keyboard.press('Escape')
      else await button(cancel).click()
      await expect(dialog).toHaveCount(0)
      await expect(button('新增模型')).toBeFocused()
      await expect(page).toHaveURL(/page=models/)
    }
    expect(host.calls.some((call) => call.url === 'drafts' && call.method === 'POST')).toBe(false)
    await button('新增模型').click()
    await button('Anthropic').click()
    await expect(page.getByLabel('接口格式', { exact: true })).toHaveValue('anthropic')
    await key.fill('sample')
    await button('OpenAI').click()
    await expect(key).toHaveValue('')
    await key.fill('test-key')
    await expect(page.getByLabel('API 根地址')).toHaveValue('https://api.openai.com/v1')
    const temp = page.getByLabel(/采样温度/)
    await expect(temp).toBeHidden()
    await page.locator('.model-advanced summary').click()
    await temp.fill('0')
    expect(await page.locator('.space-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('保存到本地').click()
    await button('本机测试 OpenAI').click()
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toMatchObject({ temperature: 0 })
    await button('编辑本机模型 OpenAI').click()
    await page.locator('.model-advanced summary').click()
    await expect(temp).toHaveValue('0')
    await temp.fill('')
    await button('保存到本地').click()
    await button('本机测试 OpenAI').click()
    await expect.poll(() => requests.length).toBe(2)
    expect(requests[1]).not.toHaveProperty('temperature')
  } finally {
    await host.close()
  }
})
