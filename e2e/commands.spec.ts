import { amount, decimal } from '../packages/ui/src/usage-cost.js'
import { contextSize, recommend } from '../packages/ui/src/chat/efficiency.js'
import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { openTaskSettings } from './settings.js'

test('命令面板搜索与追加模板，不发送、不覆盖草稿，后台任务按结果筛选', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations')
      return [
        { conversationId: 'finished', title: '早报', latestTask: 'completed', archived: true },
        { conversationId: 'running', title: '整理日志', latestTask: 'running' },
        { conversationId: 'pending', title: '修改文档', latestTask: 'running', attention: 'permission' },
      ]
    if (url === 'agent/list')
      return {
        available: false,
        items: [{ id: 'codex', title: '测试修复', status: 'failed', path: '/tmp', updated: 1 }],
      }
  })
  try {
    await page.goto('http://localhost/')
    const draft = page.getByLabel('发送消息')
    await draft.fill('保留原文')
    await page.keyboard.press('Meta+k')
    const panel = page.getByRole('dialog', { name: '命令面板' })
    const query = panel.getByRole('textbox')
    await expect(query).toBeFocused()
    await query.fill('代码审查')
    await query.press('Enter')
    await expect(draft).toHaveValue(/^保留原文\n请只读审查/)
    await expect(draft).toBeFocused()
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
    await page.keyboard.press('Control+k')
    await panel.getByText('任务', { exact: true }).first().click()
    const filter = panel.getByLabel('筛选任务状态')
    for (const [state, title] of [
      ['运行中', '整理日志'],
      ['失败', '测试修复'],
      ['已完成', '早报'],
      ['待处理', '修改文档'],
    ] as const) {
      await filter.selectOption(state)
      await expect(panel.locator('.command-list button')).toHaveCount(1)
      await expect(panel.locator('.command-list')).toContainText(title)
    }
    await panel.getByText('对话', { exact: true }).first().click()
    await query.fill('早报')
    await expect(panel.locator('.command-list')).toContainText('已归档')
    await query.press('Escape')
    await expect(panel).toBeHidden()
    const tasks = page.getByRole('dialog', { name: '任务中心' })
    const entry = page.getByRole('button', { name: '任务', exact: true })
    await expect(entry).toHaveAccessibleDescription('1 项待处理')
    await entry.click()
    await expect(tasks.locator('.task-link')).toHaveCount(4)
    await expect(tasks.locator('.task-link').first()).toContainText('等待授权')
    await tasks.getByLabel('搜索任务').fill('Codex')
    await expect(tasks.locator('.task-link')).toHaveCount(1)
    await expect(tasks.locator('.task-link')).toContainText('测试修复')
    await tasks.getByLabel('搜索任务').fill('')
    await tasks.getByRole('button', { name: '已完成', exact: true }).click()
    await expect(tasks.locator('.task-link')).toContainText('已归档')
    await tasks.getByRole('button', { name: '新建任务' }).click()
    await tasks.getByRole('button', { name: '普通任务' }).click()
    await expect(draft).toHaveValue(/^保留原文\n请只读审查/)
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
    await page.setViewportSize({ width: 320, height: 480 })
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: '命令面板' }).click()
    await expect(panel).toBeInViewport({ ratio: 1 })
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  } finally {
    await host.close()
  }
})

test('推荐依据草稿与容量，预览不切换，任务设置显示预留输出后的剩余输入', async ({ page }) => {
  const host = await localHost(page)
  try {
    for (const [name, contextWindow] of [
      ['短文', 4096],
      ['长文', 16384],
    ] as const)
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'drafts',
        body: draftFixture({
          profile: {
            name,
            model: 'model' + contextWindow,
            format: 'openai',
            baseUrl: 'http://127.0.0.1:5103/v1',
            apiKey: 'fixture',
            contextWindow,
            maxOutputTokens: 1024,
          },
        }),
      })
    await page.goto('http://localhost/')
    const draft = page.getByLabel('发送消息')
    await draft.fill('总结文件')
    await page.keyboard.press('Control+k')
    const query = page.getByLabel('搜索命令或对话')
    await query.fill('切换模型')
    await query.press('Enter')
    const suggestion = page.locator('.model-suggestion')
    await expect(suggestion).toContainText('model16384')
    await expect(suggestion).toContainText('价格未知')
    expect(await suggestion.locator('small').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await suggestion.click()
    await expect(page.locator('.provider-picker')).toBeVisible()
    await page.getByRole('button', { name: '选用模型', exact: true }).click()
    await expect(page.getByRole('button', { name: '选择会话模型' })).toContainText('model16384')
    await openTaskSettings(page)
    await expect(page.getByLabel('上下文估算')).toHaveAttribute('max', '15360')
    await draft.fill('文'.repeat(10000))
    await expect(page.locator('.context-meter')).toContainText('建议缩短输入')
  } finally {
    await host.close()
  }
})

test('选择器重新打开读取当前助手的连接价格，清除后显示未知，预览不发送', async ({ page }) => {
  let failPrices = false
  const host = await localHost(page, ({ url }) => {
    if (failPrices && url === 'usage/prices') throw Error('UNAVAILABLE')
  })
  try {
    const body = draftFixture({
      profile: {
        name: '核对',
        model: 'sample',
        format: 'openai',
        baseUrl: 'http://127.0.0.1:5103/v1',
        apiKey: 'fixture',
        contextWindow: 8192,
        maxOutputTokens: 1024,
      },
    })
    await host.request({ assistant: 'main', method: 'POST', url: 'drafts', body })
    const save = (price: { input: string; output: string; currency: string } | null) =>
      host.request({
        assistant: 'main',
        method: 'POST',
        url: 'usage/price',
        body: { binding: 'local:' + body.next.binding, price },
      })
    await save({ input: '0', output: '1.25', currency: 'USD' })
    await page.setViewportSize({ width: 360, height: 780 })
    await page.goto('http://localhost/')
    const field = page.getByLabel('发送消息')
    await field.fill('润色邮件')
    const trigger = page.getByRole('button', { name: '选择会话模型' })
    await trigger.click()
    const suggestion = page.locator('.model-suggestion')
    await expect(suggestion).toContainText('输入 0 / 输出 1.25 USD')
    expect(await suggestion.locator('small').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await save(null)
    await trigger.click()
    await expect(suggestion).toContainText('价格未知')
    await page.keyboard.press('Escape')
    failPrices = true
    await trigger.click()
    await expect(suggestion).toContainText('价格未知')
    await expect(page.locator('.provider-picker')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(field).toHaveValue('润色邮件')
    expect(host.calls.filter((c) => c.url === 'usage/ledger' || c.url.endsWith('/messages'))).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('项目记忆仅按明确选择保存，项目版本随请求提交，删除需要确认', async ({ page }) => {
  const path = 'conversations/memo'
  let notes: { id: string; text: string; source: string; created: number }[] = []
  const host = await localHost(page, ({ url, body }) => {
    if (url === path)
      return {
        messages: [],
        events: [],
        lastEventSeq: 0,
        task: null,
        fileScope: {
          version: 3,
          state: 'selected',
          directories: [{ rootId: 'root', alias: '项目', identity: 'app', path: 'src' }],
        },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === 'workflows' && body) {
      const b = body as { action: string; project: string; projectVersion: number; text: string; category: string }
      if (b.action === 'notes') return notes
      if (b.action === 'projectNote' || b.action === 'forget') {
        if (b.project !== 'memo' || b.projectVersion !== 3) throw Error('stale')
        notes = b.action === 'forget' ? [] : [{ id: 'one', text: b.text, source: b.category, created: 1 }]
        return { revision: notes.length ? 1 : 2, parallel: 1, runs: [], templates: [] }
      }
    }
  })
  try {
    await page.goto('http://localhost/?chat=memo')
    await page.getByRole('button', { name: '项目记忆', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '任务中心' })
    await dialog.getByLabel('项目记忆类型').selectOption('常用命令')
    await dialog.getByLabel('项目记忆内容').fill('pnpm test')
    await dialog.getByRole('button', { name: '保存项目记忆' }).click()
    await expect(dialog.locator('pre').filter({ hasText: 'pnpm test' })).toBeVisible()
    await dialog.getByRole('button', { name: '删除经验' }).click()
    expect(notes).toHaveLength(1)
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog.getByText('已删除经验。')).toBeVisible()
    expect(notes).toHaveLength(0)
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
  } finally {
    await host.close()
  }
})

test('压缩后仅补计新消息和草稿，推荐按连接比较同币种的输入输出单价', () => {
  const time = (ms: number) => new Date(ms).toISOString()
  const used = contextSize(
    {
      events: [
        { seq: 1, time: time(2), type: 'compact.completed', data: { status: 'completed', after: 150 } },
        { seq: 2, time: time(4), type: 'compact.completed', data: { status: 'skipped', after: 0 } },
      ],
      lastEventSeq: 2,
      task: null,
      messages: [
        { seq: 1, role: 'user', content: '旧内容'.repeat(200), time: time(1) },
        { seq: 2, role: 'assistant', content: '新', time: time(3) },
      ],
    },
    '文',
  )
  expect(used).toBe(162)
  const model = (binding: string, capacity: number) => ({
    binding,
    model: binding,
    provider: { engine: 'direct' },
    direct: { draft: { version: 'v1' }, profile: { contextWindow: capacity + 100, maxOutputTokens: 100 } },
    efforts: [],
  })
  const rows = [model('a', 2000), model('b', 3000), model('c', 100)]
  const price = (input: string, output: string, currency = 'CNY') => ({ input, output, currency })
  const rate = new Map([
    ['a', price('2', '4')],
    ['old', price('1', '1')],
    ['c', price('0', '0')],
  ])
  const daily = () => recommend(rows, '润色邮件', used, rate)!
  expect(daily().row.model).toBe('a')
  expect(recommend(rows, '总结文件', used, rate)?.row.model).toBe('b')
  rate.set('b', price('3', '5'))
  expect(daily().row.model).toBe('a')
  rate.set('b', price('3', '1'))
  expect(daily().row.model).toBe('b')
  expect(daily().reason).toContain('各有高低')
  rate.set('b', price('6', '8', 'USD'))
  expect(daily().reason).toContain('币种不同')
  expect(daily().row.model).toBe('b')
  rate.set('a', price('0', '0', 'USD'))
  expect(daily().reason).toContain('输入 0 / 输出 0 USD')
  expect(daily().row.model).toBe('a')
})

test('费用保留最小精度，区分零价和缺失用量', () => {
  const row = {
    status: 'succeeded',
    inputTokens: 1,
    outputTokens: 0,
    priceSnapshot: { input: '0.000001', output: '0', currency: 'USD' },
  }
  expect(decimal(amount(row)!)).toBe('0.000000000001')
  expect(decimal(amount({ ...row, inputTokens: 0 })!)).toBe('0')
  expect(amount({ ...row, outputTokens: null })).toBeNull()
  expect(amount({ ...row, priceSnapshot: null })).toBeNull()
  expect(amount({ ...row, status: 'sent' })).toBeNull()
})
