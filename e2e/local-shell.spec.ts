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
    const card = page.locator('article .approval')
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
