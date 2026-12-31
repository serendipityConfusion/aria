import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'

const path = 'conversations/stable'
function snapshot(texts: string[]) {
  const messages = texts.map((content, i) => ({
    content,
    seq: i + 1,
    role: i % 2 ? 'assistant' : 'user',
    time: new Date(i).toISOString(),
  }))
  return {
    messages,
    events: messages.map((m) => ({
      seq: m.seq,
      type: 'message.created',
      time: m.time,
      data: { role: m.role, messageSeq: m.seq },
    })),
    lastEventSeq: messages.length,
    task: null,
    conversationModel: {
      id: null,
      profile: 'demo',
      model: 'demo',
      modelRouteId: 'test',
      inputBudget: 4000,
      destinations: [],
    },
  }
}
async function idle() {
  await new Promise((resolve) => setTimeout(resolve, 350))
  return { page: [], notices: [], preview: null, mark: 'idle' }
}
test('千条历史按视口挂载，首尾可达，长回复分页且复制完整原文', async ({ page }) => {
  const text = '甲'.repeat(11999) + '😀' + '乙'.repeat(13000) + '末尾'
  const snap = snapshot([...Array.from({ length: 999 }, (_, i) => '第' + i + '条消息'), text])
  const host = await localHost(page, ({ url }) => {
    if (url === path) return snap
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') return idle()
  })
  try {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: (s: string) => Reflect.set(window, 'copied', s) },
      }),
    )
    await page.goto('http://localhost/?chat=stable')
    const pages = page.getByRole('group', { name: '输出分页' })
    await expect(pages).toBeInViewport()
    await expect(page.locator('.history-slot')).toHaveCount(976)
    expect(await page.locator('.answer').count()).toBeLessThan(40)
    await pages.getByText('下一页').click()
    await expect(page.locator('.paged-output pre')).toHaveText(/^😀/)
    await pages.getByText('末页').click()
    await expect(page.locator('.paged-output pre')).toContainText('末尾')
    await page.getByRole('button', { name: '复制回复' }).last().click()
    expect(await page.evaluate(() => Reflect.get(window, 'copied'))).toBe(text)
    const scroll = page.locator('.room .dialog').first()
    await scroll.evaluate((el) => (el.scrollTop = 0))
    await expect(page.getByText('第0条消息', { exact: true })).toBeInViewport()
    await scroll.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await expect(page.getByText('第0条消息', { exact: true })).toHaveCount(0)
    await expect(page.locator('.paged-output pre')).toBeInViewport()
  } finally {
    await host.close()
  }
})
test('流中断后从快照续接，隔离旧预览，保留草稿且不补发', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const interrupt = Promise.withResolvers<void>()
  let recovered = false,
    polls = 0
  const host = await localHost(page, async ({ url }, forward) => {
    if (url === path)
      return recovered
        ? snapshot(['问题', '最终结果'])
        : {
            ...snapshot(['问题']),
            task: { taskId: 't', stepId: 's', status: 'running', retryAvailable: false, mode: 'general', skill: null },
          }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') {
      if (!polls++)
        return {
          page: [],
          notices: [],
          preview: { taskId: 't', stepId: 's', messageSeq: 1, text: '临时内容'.repeat(6500) + '临时回复' },
          mark: 'partial',
        }
      if (!recovered) {
        await interrupt.promise
        throw Error('NETWORK')
      }
      return idle()
    }
    return forward()
  })
  try {
    await page.goto('http://localhost/?chat=stable')
    const live = page.locator('.answer.streaming pre')
    await expect(live).toContainText('临时回复')
    await expect.poll(() => live.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
    const field = page.getByLabel('发送消息')
    await field.fill('尚未发送')
    interrupt.resolve()
    await expect(live).toHaveCount(0)
    const reconnect = page.getByRole('button', { name: '立即重连' })
    await expect(reconnect).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    if (process.platform === 'darwin')
      await expect(page.locator('.sync-notice')).toHaveScreenshot('reconnect.png', { maxDiffPixelRatio: 0.005 })
    recovered = true
    await reconnect.click()
    await expect(page.getByText('最终结果')).toBeVisible()
    await expect(page.getByText(/已恢复连接/)).toBeVisible()
    await expect(field).toHaveValue('尚未发送')
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
    expect(host.calls.some((c) => c.url.endsWith('/poll') && (c.body as { after: number }).after === 2)).toBe(true)
  } finally {
    await host.close()
  }
})
test('过长粘贴不静默截断，输入超预算时提示拆分，设置切换保留草稿', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === path) return snapshot(['问题', '回复'])
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') return idle()
  })
  try {
    await page.goto('http://localhost/?chat=stable')
    const draft = page.getByLabel('发送消息')
    await draft.fill('原草稿')
    expect(
      await draft.evaluate((el) => {
        const data = new DataTransfer()
        data.setData('text/plain', '长'.repeat(32001))
        return el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
      }),
    ).toBe(false)
    await expect(draft).toHaveValue('原草稿')
    await expect(page.getByRole('alert')).toContainText('原草稿已保留')
    await page.getByRole('button', { name: '关闭错误提示' }).click()
    await draft.fill('字'.repeat(4000))
    await expect(page.getByText(/草稿预计已超出/)).toBeVisible()
    await page.getByRole('button', { name: '查看可用模型' }).click()
    await expect(page.getByRole('dialog', { name: '选择会话模型' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(draft).toHaveValue('字'.repeat(4000))
  } finally {
    await host.close()
  }
})

test('Codex 长历史从调用链路定位未挂载的旧工具，轮询恢复不提交操作', async ({ page }) => {
  const id = crypto.randomUUID()
  const agent = {
    id,
    title: '长历史',
    path: '',
    status: 'idle',
    model: 'mock',
    updated: 1000,
    waiting: false,
    revision: 1,
    approvals: [],
    entries: [
      { id: 'user', kind: 'user', title: '', text: '早期问题' },
      {
        id: 'build',
        kind: 'command',
        title: 'early-build',
        text: 'ok',
        status: '退出码 0',
        startedAtMs: 400,
        durationMs: 600,
      },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: 'turn' + i,
        kind: i % 2 ? 'answer' : 'user',
        title: '',
        text: '历史记录' + i,
      })),
    ],
  }
  let online = false
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/models') return { provider: 'mock', models: [] }
    if (url === 'agent/poll') {
      if ((body as { revision: number }).revision === -1) return agent
      if (!online) throw Error('NETWORK')
      return null
    }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    const draft = page.getByLabel('发送消息')
    await draft.fill('不要发送')
    const retry = page.getByRole('button', { name: '立即重连' })
    await expect(retry).toBeVisible()
    online = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(retry).toBeHidden()
    await expect(page.getByText('早期问题', { exact: true })).toHaveCount(0)
    await page.getByRole('tab', { name: /调用链路/ }).click()
    await page.locator('.trace-row').filter({ hasText: 'early-build' }).first().click()
    await page.getByRole('button', { name: /定位到第.*轮对话/ }).click()
    await expect(page.locator('.tool-row > summary')).toBeFocused()
    await expect(page.locator('.tool-row > summary')).toBeInViewport()
    await page.getByRole('button', { name: '对话详情' }).click()
    await page.getByRole('button', { name: '查找对话内容' }).click()
    const find = page.getByLabel('查找消息')
    await expect(find).toBeFocused()
    await find.fill('历史记录99')
    await expect(page.locator('.found-message')).toBeInViewport()
    await find.press('Escape')
    await expect(draft).toHaveValue('不要发送')
    expect(host.calls.some((c) => c.url === 'agent/send')).toBe(false)
  } finally {
    await host.close()
  }
})

test('历史整理成功后反馈，失败提示保留在原操作处', async ({ page }) => {
  let failed = true
  const host = await localHost(page, ({ url, method }) => {
    if (url === 'conversations') return [{ conversationId: 'demo', title: '整理历史' }]
    if (url.startsWith('conversations/demo') && method === 'POST') {
      if (failed) throw Error('FORBIDDEN')
      return null
    }
  })
  try {
    await page.goto('http://localhost/')
    await page.getByRole('button', { name: '整理历史', exact: true }).hover()
    await page.getByRole('button', { name: '对话操作 整理历史' }).click()
    const archive = page.getByRole('button', { name: '归档对话', exact: true })
    await archive.click()
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('请求校验未通过')
    await expect(page.locator('.chat-notice')).toHaveCount(0)
    failed = false
    await archive.click()
    await expect(page.locator('.chat-notice')).toHaveText('对话已归档')
  } finally {
    await host.close()
  }
})

test('权限失效停止自动重连，手动重新读取后恢复原草稿', async ({ page }) => {
  let reads = 0
  const host = await localHost(page, ({ url }) => {
    if (url === path) {
      reads++
      if (reads === 2) throw Error('FORBIDDEN')
      return snapshot(['原问题', reads === 1 ? '旧结果' : '核对后的结果'])
    }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') {
      if (reads === 1) throw Error('NETWORK')
      return idle()
    }
  })
  try {
    await page.goto('http://localhost/?chat=stable')
    await page.getByLabel('发送消息').fill('请保留')
    await expect(page.getByRole('alert')).toContainText('请求校验未通过')
    await expect(page.getByText('旧结果')).toHaveCount(0)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(page.getByText(/已恢复连接/)).toHaveCount(0)
    await page.getByRole('button', { name: '重新读取对话' }).click()
    await expect(page.getByText('核对后的结果')).toBeVisible()
    await expect(page.getByLabel('发送消息')).toHaveValue('请保留')
    expect(reads).toBe(3)
  } finally {
    await host.close()
  }
})

test('窄屏查找千条对话，循环定位未挂载消息和分页原文，保留输入焦点与草稿', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const texts = Array.from({ length: 1000 }, (_, i) => '记录' + i)
  texts[1] = '**Needle** 在开头，needle 再次出现'
  texts[520] = 'İ 中间 NEEDLE [a.*]'
  texts[999] = '甲'.repeat(11999) + '😀' + '乙'.repeat(13100) + 'needle 在末页'
  const snap = snapshot(texts)
  const host = await localHost(page, ({ url }) => {
    if (url === path) return snap
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') return idle()
  })
  try {
    await page.goto('http://localhost/?chat=stable')
    const draft = page.getByLabel('发送消息')
    await expect(page.locator('.paged-output')).toBeInViewport()
    await draft.fill('草稿')
    await page.keyboard.press('Control+f')
    const field = page.getByLabel('查找消息')
    await expect(field).toBeFocused()
    await field.fill('needle')
    const bar = page.locator('.message-find')
    const found = page.locator('.found-message')
    await expect(bar.getByRole('status')).toHaveText('1 / 3')
    await expect(found).toContainText('在开头')
    await expect(found).toBeInViewport()
    await expect(bar.locator('mark')).toHaveText('Needle')
    const highlighted = () =>
      page.evaluate(() => Array.from(CSS.highlights.get('aria-match') ?? [], (r) => r.toString()))
    await expect.poll(highlighted).toEqual(['Needle'])
    if (process.platform === 'darwin')
      await expect(bar).toHaveScreenshot('find-compact.png', { maxDiffPixelRatio: 0.005 })
    await field.press('Enter')
    await expect(found).toContainText('中间')
    await expect.poll(highlighted).toEqual(['NEEDLE'])
    await expect(found).toBeInViewport()
    await field.press('Shift+Enter')
    await expect(found).toContainText('在开头')
    await bar.getByLabel('上一条匹配').click()
    await expect(found.locator('pre')).toContainText('在末页')
    await expect(found.locator('pre')).toBeInViewport()
    await expect
      .poll(() => found.locator('pre').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThan(2)
    await field.fill('😀')
    await expect(found.locator('pre')).toHaveText(/^😀/)
    await page.getByRole('group', { name: '输出分页' }).getByText('末页').click()
    await expect(found.locator('pre')).toContainText('在末页')
    await field.press('Enter')
    await expect(found.locator('pre')).toHaveText(/^😀/)
    await field.fill('[a.*]')
    await expect(bar.locator('mark')).toHaveText('[a.*]')
    await expect(found).toContainText('中间')
    expect(JSON.stringify(host.calls)).not.toContain('[a.*]')
    await field.fill('找不到的消息')
    await expect(bar).toContainText('无匹配')
    await expect(found).toHaveCount(0)
    await expect.poll(highlighted).toEqual([])
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await field.press('Escape')
    await expect(draft).toBeFocused()
    await expect(draft).toHaveValue('草稿')
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
  } finally {
    await host.close()
  }
})
