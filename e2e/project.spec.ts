import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'
test('项目计划、命令状态和逐条撤销，冲突时保留预览', async ({ page }) => {
  const id = 'project-fixture'
  const path = 'conversations/' + id
  let attempts = 0
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        messages: [{ seq: 1, role: 'user', content: '修复代码' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        task: null,
        project: {
          plan: { steps: ['检查', '修复'], completed: 2 },
          commands: [{ command: 'make test', result: '退出码 0' }],
          changes: [{ name: 'main.ts', id: 'change' }],
        },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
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
    await panel.getByText('1 次文件变更').click()
    await panel.getByRole('button', { name: /查看差异/ }).click()
    await expect(panel).toContainText('old line')
    await expect(panel).toContainText('new line')
    const undo = panel.getByRole('button', { name: '撤销此次修改' })
    await undo.click()
    await expect(panel.getByRole('alert')).toContainText('无法撤销')
    await undo.click()
    await expect(panel).not.toContainText('main.ts')
  } finally {
    await host.close()
  }
})
