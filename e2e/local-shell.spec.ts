import { test, expect } from '@playwright/test'
import { localHost } from './local-host.js'
test('本机 Shell 显示调用入口和审批范围', async ({ page }) => {
  const host = await localHost(page, async (payload, forward) => {
    const panel = await forward()
    if (payload.url !== 'library' || payload.method !== 'GET') return panel
    return {
      ...(panel as object),
      shell: 'ready',
    }
  })
  try {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.goto('http://localhost/?page=plugins')
    const section = page.getByLabel('本机 Shell', { exact: true })
    await section.getByText('本机 Shell · 逐次确认').click()
    await expect(section).toContainText('/skill shell.run')
    await expect(section).toContainText('修改不会写回')
    await expect(section).toContainText('可能向外部发送数据')
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(host.calls.filter((c) => c.method === 'POST')).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('窄屏完整展示 Shell 管道和标准输入，只能批准一次或拒绝', async ({ page }) => {
  const path = 'conversations/shell'
  const command = 'sort | uniq | wc -l'
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations')
      return [
        {
          conversationId: 'shell',
          title: '统计行数',
          attention: 'shell',
          updated: Date.now(),
          archived: true,
        },
      ]
    if (url === path)
      return {
        conversationModel: {
          id: 'demo',
          name: '验收模型',
          model: 'demo',
          profile: 'demo',
          modelRouteId: 'test',
          destinations: [],
        },
        messages: [{ seq: 1, role: 'user', content: '用 Shell 统计行数' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        task: {
          taskId: 't',
          retryAvailable: false,
          status: 'waiting_permission',
          permission: {
            requestId: 'req',
            revision: 1,
            policyRevision: 1,
            callId: 'call',
            expiresAt: Date.now() + 60000,
            toolId: 'shell.isolated',
            purpose: '统计行数',
            resource: '/bin/bash · 空临时目录 · 禁止联网',
            destination: '当前模型',
            onceOnly: true,
            shellRequest: true,
            arguments: JSON.stringify({ command, stdin: 'a\nb\n' }),
          },
        },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
  })
  try {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto('http://localhost/?chat=shell')
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: /待处理/ }).click()
    const inbox = page.getByRole('navigation', { name: '待处理事项' })
    await expect(inbox.getByText('授权记录与撤销')).toBeVisible()
    await inbox.getByRole('button', { name: /确认运行命令.*已归档/ }).click()
    const card = page.locator('article .approval')
    await expect(card).toBeFocused()
    await expect(card.locator('pre')).toHaveText([command, JSON.stringify('a\nb\n')])
    await expect(card).toContainText('标准输入 · 4 字节')
    await expect(card.getByRole('button')).toHaveCount(2)
    await expect(card.getByRole('button', { name: '运行一次' })).toBeEnabled()
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(host.calls.filter((c) => c.url === path + '/permission')).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('Shell 仅显示当前任务的实时输出，收到结束回执后移除', async ({ page }) => {
  const path = 'conversations/live'
  let current = 'other'
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        conversationModel: {
          id: 'demo',
          name: '验收模型',
          model: 'demo',
          profile: 'demo',
          modelRouteId: 'test',
          destinations: [],
        },
        messages: [{ seq: 1, role: 'user', content: '检查项目' }],
        events: [
          { seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } },
          {
            seq: 2,
            type: 'tool.attempt',
            taskId: 'task',
            data: { toolId: 'shell.scratch', callId: 'build', attempt: 1, target: 'server' },
          },
        ],
        lastEventSeq: 2,
        task: { taskId: 'task', retryAvailable: false, status: 'running' },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/shell')
      return current
        ? {
            taskId: current,
            callId: 'build',
            elapsedMs: 2700,
            timeoutMs: 90000,
            stdout: current === 'task' ? '编译中' : '不属于本轮',
            stderr: '警告',
          }
        : null
  })
  try {
    await page.setViewportSize({ width: 320, height: 680 })
    await page.goto('http://localhost/?chat=live')
    const live = page.getByLabel('Shell 运行进度')
    await expect.poll(() => host.calls.filter((c) => c.url === path + '/shell').length).toBeGreaterThan(0)
    await expect(live).toHaveCount(0)
    current = 'task'
    await expect(live).toContainText('编译中')
    await expect(live).toContainText('警告')
    await expect(live).toContainText('2 / 90 秒')
    await expect(page.getByRole('button', { name: '停止', exact: true })).toBeEnabled()
    current = ''
    await expect(live).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('对话菜单支持方向键与焦点返回，输入法组字时不移动焦点', async ({ page }) => {
  const host = await localHost(page, ({ url }) =>
    url === 'conversations' ? [{ conversationId: 'menu', title: '示例项目', updated: Date.now() }] : undefined,
  )
  try {
    await page.goto('http://localhost/')
    await page.getByTitle('示例项目', { exact: true }).hover()
    const trigger = page.getByRole('button', { name: '对话操作 示例项目' })
    await trigger.click()
    const menu = page.getByRole('dialog', { name: '对话操作 示例项目' })
    const actions = menu.locator('button:enabled')
    await actions.first().focus()
    await actions.first().dispatchEvent('keydown', { key: 'ArrowDown', isComposing: true })
    await expect(actions.first()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(actions.nth(1)).toBeFocused()
    await page.keyboard.press('End')
    await expect(actions.last()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(actions.first()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(trigger).toBeFocused()
  } finally {
    await host.close()
  }
})
