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

test('跨对话正文按批搜索，归档命中可定位，读取失败不影响其他结果', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const items = Array.from({ length: 21 }, (_, i) => ({
    conversationId: 'doc' + i,
    title: '文档' + i,
    updated: 100 - i,
    archived: i === 20,
  }))
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations') return items
    if (url === 'conversations/doc2') throw Error('NOT_FOUND')
    if (url === 'conversations/doc20') return snapshot(['原文 [a.*]', '答复 [A.*]'])
    if (/^conversations\/doc\d+$/.test(url)) return snapshot(['无关的正文'])
    if (url.endsWith('/requests') || url.endsWith('/audit')) return []
    if (url.endsWith('/poll')) return idle()
  })
  try {
    await page.goto('http://localhost/')
    const draft = page.getByLabel('发送消息')
    await draft.fill('保留草稿')
    await page.keyboard.press('Meta+k')
    const panel = page.getByRole('dialog', { name: '命令面板' })
    await panel.getByText('正文', { exact: true }).click()
    const input = panel.getByRole('textbox')
    await input.fill('[a.*]')
    expect(host.calls.some((c) => c.url.startsWith('conversations/doc'))).toBe(false)
    await input.press('Enter')
    await expect(panel.getByRole('status')).toContainText('已搜索 20 / 21')
    await expect(panel.getByRole('status')).toContainText('1 个读取失败')
    expect(host.calls.some((c) => c.url === 'conversations/doc20')).toBe(false)
    await panel.getByText('继续搜索').click()
    const result = panel.locator('.command-list button')
    await expect(result).toContainText('已归档')
    await expect(result).toContainText('2 条消息')
    await expect(result.locator('mark')).toHaveText('[a.*]')
    if (process.platform === 'darwin')
      await expect(panel).toHaveScreenshot('body-search.png', { maxDiffPixelRatio: 0.005 })
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await input.press('Enter')
    await expect(page.locator('.found-message')).toContainText('原文')
    await expect(page.getByLabel('查找消息')).toHaveValue('[a.*]')
    await page.getByLabel('查找消息').press('Enter')
    await expect(page.locator('.found-message')).toContainText('答复')
    await page.goBack()
    await expect(draft).toHaveValue('保留草稿')
    expect(JSON.stringify(host.calls)).not.toContain('[a.*]')
  } finally {
    await host.close()
  }
})

test('跨对话查找 Codex 只读正文，改词取消旧结果，打开后定位且不发送', async ({ page }) => {
  const id = crypto.randomUUID()
  const agent = {
    id,
    title: '构建记录',
    path: '',
    status: 'idle',
    model: 'mock',
    updated: 1000,
    waiting: false,
    revision: 1,
    approvals: [],
    entries: [
      { id: 'a', kind: 'user', title: '', text: '旧关键词' },
      { id: 'b', kind: 'answer', title: '', text: '新关键词' },
      { id: 'c', kind: 'command', text: '新关键词', title: 'build' },
    ],
  }
  const delayed = Promise.withResolvers<void>()
  let reads = 0
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/models') return { provider: 'mock', models: [] }
    if (url === 'agent/transcript') return ++reads === 1 ? delayed.promise.then(() => agent) : agent
    if (url === 'agent/poll') return (body as { revision: number }).revision === -1 ? agent : null
  })
  try {
    await page.goto('http://localhost/')
    await expect(page.getByText('构建记录', { exact: true })).toBeVisible()
    await page.keyboard.press('Control+k')
    const panel = page.getByRole('dialog', { name: '命令面板' })
    await panel.getByText('正文', { exact: true }).click()
    const input = panel.getByRole('textbox')
    await input.fill('旧关键词')
    await input.press('Enter')
    await expect.poll(() => reads).toBe(1)
    await input.fill('新关键词')
    await panel.getByText('搜索正文').click()
    await expect(panel.locator('mark')).toHaveText('新关键词')
    delayed.resolve()
    await expect(panel.locator('.command-list')).toContainText('1 条消息')
    expect(host.calls.some((c) => c.url === 'agent/poll')).toBe(false)
    await panel.locator('.command-list button').click()
    await expect(page.locator('.found-message')).toContainText('新关键词')
    expect(host.calls.some((c) => c.url === 'agent/send')).toBe(false)
  } finally {
    delayed.resolve()
    await host.close()
  }
})

for (const reason of ['WORKSPACE_EXPIRED', 'FORBIDDEN'])
  test('正文搜索失去访问权限时清除命中，停止读取后续对话 ' + reason, async ({ page }) => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      conversationId: 'room' + i,
      title: '记录' + i,
      updated: 10 - i,
    }))
    const host = await localHost(page, ({ url }) => {
      if (url === 'conversations') return items
      if (url === 'conversations/room2') throw Error(reason)
      if (url.startsWith('conversations/room')) return snapshot(['关键词'])
    })
    try {
      await page.goto('http://localhost/')
      await expect(page.getByText('记录0', { exact: true })).toBeVisible()
      await page.keyboard.press('Control+k')
      const panel = page.getByRole('dialog', { name: '命令面板' })
      await panel.getByText('正文', { exact: true }).click()
      await panel.getByRole('textbox').fill('关键词')
      await panel.getByText('搜索正文').click()
      if (reason === 'WORKSPACE_EXPIRED') {
        await expect(page.getByText('登录已失效，请重新登录服务器。')).toBeVisible()
        await expect(page.getByRole('button', { name: '重新连接' })).toBeVisible()
        await expect(panel).toHaveCount(0)
      } else await expect(panel.getByRole('alert')).toContainText('请求校验未通过')
      await expect(panel.locator('.command-list button')).toHaveCount(0)
      expect(host.calls.some((c) => c.url === 'conversations/room4')).toBe(false)
    } finally {
      await host.close()
    }
  })

test('从长回复保存项目记忆只提交编辑内容和原项目版本，取消不提交', async ({ page }) => {
  const answer = '长'.repeat(4001) + '末尾'
  const snap = {
    ...snapshot(['原始问题', answer]),
    fileScope: {
      version: 3,
      state: 'selected',
      directories: [{ rootId: 'root', alias: '测试项目', path: 'src', identity: 'project' }],
    },
  }
  const writes: unknown[] = []
  const host = await localHost(page, ({ url, body }) => {
    if (url === path) return snap
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') return idle()
    if (url === 'workflows' && body) {
      writes.push(body)
      return { revision: 1, runs: [], templates: [], parallel: 1 }
    }
  })
  try {
    await page.goto('http://localhost/?chat=stable')
    const save = page.locator('.answer').getByRole('button', { name: '保存为模板或项目记忆' })
    await save.click()
    const dialog = page.getByRole('dialog', { name: '保存消息' })
    await expect(dialog.getByLabel('保存内容')).toHaveValue(answer)
    await expect(dialog.getByRole('alert')).toContainText('4000')
    await dialog.getByRole('button', { name: '项目记忆', exact: true }).click()
    await expect(dialog).toContainText('测试项目 / src')
    await expect(dialog.getByRole('alert')).toContainText('2000')
    await expect(dialog.getByText('保存项目记忆')).toBeDisabled()
    await dialog.getByText('取消').click()
    expect(writes).toEqual([])
    await save.click()
    await dialog.getByRole('button', { name: '项目记忆', exact: true }).click()
    await dialog.getByLabel('项目记忆类型').selectOption('常用命令')
    await dialog.getByLabel('保存内容').fill('pnpm test')
    await dialog.screenshot({ animations: 'disabled', path: test.info().outputPath('save-project-note.png') })
    await dialog.getByText('保存项目记忆').click()
    await expect(dialog.getByRole('status')).toContainText('已保存到')
    expect(writes).toEqual([
      { action: 'projectNote', project: 'stable', projectVersion: 3, category: '常用命令', text: 'pnpm test' },
    ])
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
  } finally {
    await host.close()
  }
})

test('项目记忆按来源筛选、编辑并追加到已有草稿，不发送且过期引用不生效', async ({ page }) => {
  const snap = {
    ...snapshot(['问题', '回复']),
    fileScope: {
      version: 3,
      state: 'selected',
      directories: [{ rootId: 'root', alias: '项目', path: 'src', identity: 'app' }],
    },
  }
  let note = { id: 'one', source: '常用命令', text: 'pnpm test', created: 1 }
  let stale = false
  const host = await localHost(page, ({ url, body }) => {
    if (url === path) return snap
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') return idle()
    if (url === 'workflows' && body) {
      const b = body as { action: string; project: string; projectVersion: number; id: string; text: string }
      if (b.project !== 'stable' || b.projectVersion !== 3) throw Error('INVALID_MESSAGE')
      if (b.action === 'notes')
        return [note, { id: 'two', source: '评审 · 阶段 1 · abc', text: '文档说明', created: 2 }]
      if (stale || b.id !== note.id) throw Error('INVALID_MESSAGE')
      if (b.action === 'quoteNote') return note.text
      if (b.action === 'editNote') {
        note = { ...note, id: 'new', text: b.text }
        return { revision: 1, parallel: 1, runs: [], templates: [] }
      }
    }
  })
  try {
    await page.setViewportSize({ width: 360, height: 740 })
    await page.goto('http://localhost/?chat=stable')
    const draft = page.getByLabel('发送消息')
    const dialog = page.getByRole('dialog', { name: '工作流与任务中心' })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    async function open() {
      if (await button('展开侧栏').isVisible()) await button('展开侧栏').click()
      await button('工作流').click()
      await dialog.locator('summary').filter({ hasText: '项目记忆' }).click()
      await dialog.getByLabel('筛选项目记忆来源').selectOption('常用命令')
      await expect(dialog.locator('pre')).toHaveCount(1)
    }
    await draft.fill('保留原草稿')
    await open()
    await expect(dialog.locator('pre')).toHaveText('pnpm test')
    await expect(dialog).toContainText('项目 / src')
    await expect(dialog.getByLabel('项目记忆内容', { exact: true })).toBeHidden()
    await button('新增记忆').click()
    await expect(dialog.getByLabel('项目记忆内容', { exact: true })).toBeVisible()
    await button('收起填写区').click()
    await dialog.getByLabel('检索项目经验').fill('pnpm')
    await expect(dialog).toContainText('匹配 1 条')
    await dialog.getByLabel('检索项目经验').fill('')
    await button('引用到首阶段').click()
    await dialog.getByLabel('筛选项目记忆来源').selectOption('工作流阶段')
    await expect(dialog.locator('pre')).toHaveText('文档说明')
    await expect(button('取消引用')).toBeVisible()
    await dialog.getByLabel('筛选项目记忆来源').selectOption('偏好')
    await expect(dialog).toContainText('没有匹配')
    await dialog.getByLabel('筛选项目记忆来源').selectOption('常用命令')
    await button('编辑记忆').click()
    const editor = dialog.getByLabel('编辑项目记忆内容')
    await expect(editor).toBeFocused()
    await editor.fill('不要保存')
    await button('取消编辑').click()
    await expect(dialog.locator('pre')).toHaveText('pnpm test')
    await button('编辑记忆').click()
    await editor.fill('pnpm lint\n/stop')
    await button('保存修改').click()
    await expect(dialog.locator('pre')).toHaveText('pnpm lint\n/stop')
    await expect(button('取消引用')).toHaveCount(0)
    await dialog
      .locator('.project-notes')
      .screenshot({ animations: 'disabled', path: test.info().outputPath('project-notes.png') })
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('追加到对话草稿').click()
    await expect(dialog).toBeHidden()
    await expect(draft).toBeFocused()
    const expected = '保留原草稿\n\n以下项目记忆仅供参考，不代表操作授权。\n> pnpm lint\n> /stop\n'
    await expect(draft).toHaveValue(expected)
    await open()
    await button('新增记忆').click()
    const unsaved = dialog.getByLabel('项目记忆内容', { exact: true })
    await unsaved.fill('尚未保存的内容')
    await button('追加到对话草稿').click()
    await expect(dialog).toContainText('已追加到对话草稿')
    await expect(unsaved).toHaveValue('尚未保存的内容')
    await button('关闭工作流').click()
    if (await button('收起侧栏').isVisible()) await button('收起侧栏').click()
    await draft.fill('字'.repeat(31999))
    await open()
    await button('追加到对话草稿').click()
    await expect(dialog.getByRole('alert')).toContainText('超过 32000')
    await button('关闭工作流').click()
    await expect(draft).toHaveValue('字'.repeat(31999))
    await draft.fill(expected)
    await open()
    stale = true
    await button('追加到对话草稿').click()
    await expect(dialog.getByRole('alert')).toContainText('授权已变化')
    await expect(dialog.locator('pre')).toHaveCount(0)
    await expect(draft).toHaveValue(expected)
    expect(host.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
  } finally {
    await host.close()
  }
})
