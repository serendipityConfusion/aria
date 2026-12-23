import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'
test('项目计划、命令状态和逐条撤销，冲突时保留预览', async ({ page }) => {
  const id = 'project-fixture'
  const path = 'conversations/' + id
  let attempts = 0
  const check = {
    id: 'cmd',
    command: 'make test',
    result: '退出码 0',
    state: 'succeeded',
    check: 'test',
    completedAt: Date.UTC(2026, 11, 23, 12),
  }
  let receipts = 0
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        messages: [{ seq: 1, role: 'user', content: '修复代码' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        task: null,
        project: {
          plan: { steps: ['检查', '修复'], completed: 2 },
          commands: [check],
          lastCheck: check,
          changes: [{ name: 'main.ts', id: 'change' }],
        },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/commands/cmd/receipt') {
      receipts++
      return { output: '退出码 0\nPASS · example.test.ts' }
    }
    if (url === path + '/changes/change/preview') return { mode: 'replace', before: 'old line', after: 'new line' }
    if (url === path + '/changes/change/undo') {
      if (!attempts++) throw Error('FILE_CHANGED')
      return {}
    }
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '项目执行' })
    await expect(panel).toContainText('执行计划 · 2/2')
    await expect(panel).toContainText('退出码 0')
    await expect(panel).toContainText('测试命令成功')
    await expect(panel).toContainText('最近验证')
    expect(receipts).toBe(0)
    await panel.getByRole('button', { name: '查看回执' }).click()
    await expect(panel).toContainText('PASS · example.test.ts')
    await panel.getByRole('button', { name: '收起回执' }).click()
    expect(receipts).toBe(1)
    await panel.getByText('1 次文件变更').click()
    await panel.getByRole('button', { name: /查看差异/ }).click()
    await expect(panel).toContainText('old line')
    await expect(panel).toContainText('new line')
    const undo = panel.getByRole('button', { name: '撤销此次修改' })
    await undo.click()
    await expect(panel.getByRole('alert')).toContainText('无法撤销')
    await undo.click()
    await expect(panel).not.toContainText('main.ts')
    await expect(panel).toContainText('待验证')
    await expect(panel).not.toContainText('测试命令成功')
  } finally {
    await host.close()
  }
})

test('命令回执未知时刷新不重放，用户可以结束任务并保留草稿', async ({ page }) => {
  const id = 'uncertain-command'
  const path = 'conversations/' + id
  let stopped = false
  const host = await localHost(page, ({ url, body }) => {
    if (url === path)
      return {
        messages: [
          { seq: 1, role: 'user', content: '运行 make test' },
          { seq: 2, role: 'assistant', content: '命令结果未知，请先核对结果。' },
        ],
        events: [
          { seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } },
          { seq: 2, type: 'message.created', data: { messageSeq: 2, role: 'assistant' } },
          { seq: 3, type: 'task.waiting_input', data: {} },
          ...(stopped ? [{ seq: 4, type: 'task.cancelled', data: {} }] : []),
        ],
        lastEventSeq: stopped ? 4 : 3,
        task: stopped
          ? null
          : { taskId: 'pending', status: 'waiting_input', retryAvailable: false, projectMode: 'verify' },
        project: { commands: [{ command: 'make test', result: '命令结果未知' }], changes: [] },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/messages') {
      stopped = (body as { text: string }).text === '/stop'
      return { taskId: 'pending', messageSeq: null }
    }
  })
  try {
    await page.setViewportSize({ width: 360, height: 760 })
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '项目执行' })
    const end = page.getByRole('button', { name: '结束任务', exact: true })
    await expect(panel).toContainText('命令结果未知')
    await page.reload()
    await expect(page.getByRole('button', { name: '项目任务模式，只测试' })).toBeVisible()
    await expect(panel).toContainText('make test')
    await expect(end).toBeInViewport()
    await expect(page.getByRole('button', { name: /重试当前步骤|继续执行/ })).toHaveCount(0)
    const sends = () => host.calls.filter((c) => c.url === path + '/messages').map((c) => c.body)
    expect(sends()).toHaveLength(0)
    const draft = page.locator('textarea').first()
    await draft.fill('先检查构建日志')
    await end.click()
    await expect.poll(sends).toEqual([expect.objectContaining({ text: '/stop' })])
    await expect(end).toHaveCount(0)
    await expect(page.getByRole('button', { name: '项目任务模式，自动' })).toBeVisible()
    expect(sends()[0]).not.toHaveProperty('projectMode')
    await expect(draft).toHaveValue('先检查构建日志')
    expect(sends()).toHaveLength(1)
  } finally {
    await host.close()
  }
})

test('项目计划、命令状态：窄屏保留失败证据，后续构建成功不覆盖测试失败', async ({ page }) => {
  const id = 'checks'
  const path = 'conversations/' + id
  const failed = { id: 'failed', command: 'make test', check: 'test', state: 'failed', result: '退出码 2' }
  const build = { id: 'built', command: 'make build', check: 'build', state: 'succeeded', result: '退出码 0' }
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        messages: [{ seq: 1, role: 'user', content: '验证' }],
        events: [],
        lastEventSeq: 1,
        task: null,
        project: { changes: [], commands: [build, failed], lastCheck: build, failedCheck: failed },
      }
    if (url === path + '/commands/failed/receipt')
      return { output: '退出码 2\nFAIL src/example.test.ts\n' + 'x'.repeat(512) }
    if (url === path + '/requests' || url === path + '/audit') return []
  })
  try {
    await page.setViewportSize({ width: 360, height: 760 })
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '项目执行' })
    await expect(panel).toContainText('仍有验证未通过')
    await expect(panel).not.toContainText('构建命令成功')
    await panel.getByRole('button', { name: '查看回执' }).last().click()
    await expect(panel).toContainText('FAIL src/example.test.ts')
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(host.calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('项目任务模式切换后需恢复原模式才能重试', async ({ page }) => {
  const id = 'retry-mode'
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations/' + id)
      return {
        messages: [{ seq: 1, role: 'user', content: '修复项目代码' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        task: { taskId: 'pending', status: 'waiting_input', retryAvailable: true, projectMode: 'modify' },
      }
    if (url.endsWith('/requests') || url.endsWith('/audit')) return []
  })
  try {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('http://localhost/?chat=' + id)
    await expect(button('重试当前步骤')).toBeEnabled()
    await page.reload()
    await button('项目任务模式，允许修改').click()
    await page.getByRole('button', { name: /^解释/ }).click()
    await expect(button('重试当前步骤')).toHaveCount(0)
    const count = () => host.calls.filter((c) => c.url.endsWith('/messages')).length
    const before = count()
    await button('恢复原模式以重试').click()
    await expect(button('项目任务模式，允许修改')).toBeEnabled()
    await expect(button('重试当前步骤')).toBeEnabled()
    expect(count()).toBe(before)
  } finally {
    await host.close()
  }
})
