import { expect, test, type Page } from '@playwright/test'
import { localHost } from './local-host.js'

async function sidebar(page: Page) {
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations')
      return [
        { conversationId: 'new', title: '周报整理', updated: Date.now() },
        { conversationId: 'old', title: 'Aria 项目计划', updated: 1 },
        { conversationId: 'archive', title: 'Aria 旧计划', updated: 0, archived: true },
      ]
    if (url === 'agent/list')
      return {
        available: false,
        items: [{ id: 'old', title: '本机工具', path: '/sample', updated: 2, status: 'idle' }],
      }
  })
  await page.goto('http://localhost/')
  await page.getByText('周报整理', { exact: true }).waitFor()
  return host
}
test('标题搜索跨归档保留关键词，收藏按助手隔离并同步其他窗口', async ({ page, context }) => {
  const host = await sidebar(page)
  const other = await context.newPage()
  const second = await sidebar(other)
  try {
    const input = page.getByRole('searchbox', { name: '搜索对话标题' })
    const rows = page.locator('.conversation-row')
    await expect(rows).toHaveCount(3)
    await input.fill('  aRIA ')
    await expect(rows).toHaveText(['Aria 项目计划'])
    await page.getByRole('button', { name: /已归档/ }).click()
    await expect(rows).toHaveText(['Aria 旧计划'])
    await page.getByRole('button', { name: '最近对话' }).click()
    await input.press('ArrowDown')
    const plan = page.getByRole('button', { name: 'Aria 项目计划', exact: true })
    await expect(plan).toBeFocused()
    await plan.click({ button: 'right' })
    await page.getByRole('button', { name: '收藏对话', exact: true }).click()
    await expect(other.locator('.conversation-row').first()).toHaveAttribute('data-day', '收藏')
    await input.fill('无结果')
    await expect(page.getByText('没有匹配的对话')).toBeVisible()
    await input.press('Escape')
    await expect(input).toHaveValue('')
    await expect(rows).toHaveText(['Aria 项目计划', '周报整理', '本机工具'])
    await page.reload()
    await expect(rows.first()).toHaveAttribute('data-day', '收藏')
    await expect(page.locator('.history-star')).toHaveCount(1)
    await page.getByText('本机工具', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: '收藏对话', exact: true }).click()
    await expect(page.locator('.history-star')).toHaveCount(2)
    await expect(other.locator('.history-star')).toHaveCount(2)
    await page.getByText('Aria 项目计划', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: '取消收藏对话' }).click()
    await expect(other.locator('.history-star')).toHaveCount(1)
    await other.goto('http://localhost/?assistant=life')
    await expect(other.getByText('本机工具', { exact: true })).toBeVisible()
    await expect(other.locator('.history-star')).toHaveCount(0)
  } finally {
    await second.close()
    await host.close()
  }
})
test('收藏存储失败时保留本页操作，搜索与收藏不改变草稿', async ({ page }) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('aria.history.favorites.')) throw Error('blocked')
      set.call(this, key, value)
    }
  })
  const host = await sidebar(page)
  try {
    const draft = page.getByLabel('发送消息')
    await draft.fill('未发送的草稿')
    await page.getByRole('searchbox').fill('周报')
    await page.getByText('周报整理', { exact: true }).click({ button: 'right' })
    await page.getByRole('button', { name: '收藏对话', exact: true }).click()
    await expect(page.getByText('收藏仅在当前页面有效')).toBeVisible()
    await page.getByRole('button', { name: '清空搜索' }).click()
    await expect(page.getByRole('searchbox')).toBeFocused()
    await expect(page.locator('.history-star')).toHaveCount(1)
    await expect(draft).toHaveValue('未发送的草稿')
  } finally {
    await host.close()
  }
})
test.describe('触屏侧栏', () => {
  test.use({ hasTouch: true, reducedMotion: 'reduce' })
  test('窄屏没有横向溢出，关闭侧栏后焦点回到展开按钮', async ({ page }) => {
    const host = await sidebar(page)
    try {
      for (const [width, height] of [
        [320, 560],
        [640, 360],
      ] as const) {
        await page.setViewportSize({ width, height })
        const open = page.getByRole('button', { name: '展开侧栏' })
        await open.click()
        const aside = page.locator('.workspace > aside')
        await expect(aside).toHaveCSS('animation-name', 'none')
        expect(await aside.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        const menu = page.getByRole('button', { name: '对话操作 周报整理' })
        await expect(menu).toHaveCSS('opacity', '1')
        expect(await menu.evaluate((el) => Math.min(el.clientWidth, el.clientHeight))).toBeGreaterThanOrEqual(40)
        await menu.click()
        await expect(page.getByRole('dialog')).toBeInViewport({ ratio: 1 })
        await page.keyboard.press('Escape')
        await expect(menu).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(open).toBeFocused()
      }
    } finally {
      await host.close()
    }
  })
})

test('矮窗口与宽屏下欢迎页的建议和输入框完整可见', async ({ page }) => {
  const host = await sidebar(page)
  try {
    for (const [width, height] of [
      [820, 500],
      [1680, 950],
    ] as const) {
      await page.setViewportSize({ width, height })
      await expect(page.locator('.chat-start .prompts')).toBeInViewport({ ratio: 1 })
      await expect(page.getByLabel('发送消息')).toBeInViewport({ ratio: 1 })
      expect(await page.locator('.workspace').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
  } finally {
    await host.close()
  }
})
