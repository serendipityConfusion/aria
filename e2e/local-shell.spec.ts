import { test, expect } from '@playwright/test'
import { localHost } from './local-host.js'
test('本机 Shell 显示调用入口和审批范围', async ({ page }) => {
  const host = await localHost(page, async (payload, forward) => {
    if (payload.url === 'shell/settings')
      return payload.method === 'GET' ? { env: {}, timeout: 90, path: 'brew' } : payload.body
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
    await section.getByText('本机 Shell · 运行与授权').click()
    await expect(section).toContainText('/skill shell.run')
    await expect(section).toContainText('修改不会自动写回')
    await expect(section).toContainText('可能向外部发送数据')
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(host.calls.filter((c) => c.method === 'POST')).toHaveLength(0)
    await section.getByText('配置运行环境').click()
    const env = section.getByLabel('构建环境变量')
    await env.fill('CI=true\nCI=false')
    await section.getByText('保存运行环境').click()
    await expect(section.getByRole('status')).toContainText('无法读取或保存')
    await env.fill('CI=true')
    await section.getByRole('spinbutton').fill('200')
    await section.getByText('保存运行环境').click()
    await expect(section.getByRole('status')).toContainText('已保存')
    expect(host.calls.filter((c) => c.method === 'POST' && c.url === 'shell/settings').map((c) => c.body)).toEqual([
      { path: 'brew', timeout: 200, env: { CI: 'true' } },
    ])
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

test('副本差异默认不勾选，只提交用户选择的文件名', async ({ page }) => {
  const url = 'conversations/patch'
  const status = { commands: [], changes: [], needsCheck: false }
  const host = await localHost(page, ({ url: path }) => {
    if (path === url)
      return {
        conversationModel: {
          id: 'demo',
          name: '验收模型',
          model: 'demo',
          profile: 'demo',
          modelRouteId: 'test',
          destinations: [],
        },
        messages: [{ seq: 1, role: 'user', content: '用 Shell 修改项目' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        task: { taskId: 't', retryAvailable: false, status: 'completed', projectMode: 'modify' },
        project: { ...status, batches: [{ id: 'patch', count: 2, applied: false, skipped: 0 }] },
      }
    if (path === url + '/scratch/patch/preview')
      return {
        changes: [
          { name: 'index.js', before: 'original', after: 'updated' },
          { name: 'old.txt', before: 'obsolete', after: null },
        ],
        skipped: 0,
      }
    if (path === url + '/scratch/patch/apply')
      return { ...status, needsCheck: true, batches: [{ id: 'undo', count: 1, applied: true, skipped: 0 }] }
    if (path === url + '/requests' || path === url + '/audit') return []
  })
  try {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.goto('http://localhost/?chat=patch')
    await page.getByText('逐文件查看差异').click()
    await expect(page.getByText('删除文件', { exact: true })).toBeVisible()
    const save = page.getByRole('button', { name: /确认写回/ })
    await expect(save).toBeDisabled()
    await page.getByRole('checkbox', { name: 'index.js' }).check()
    await save.click()
    await expect(page.getByText('查看撤销差异')).toBeVisible()
    expect(host.calls.filter((c) => c.url === url + '/scratch/patch/apply').map((c) => c.body)).toEqual([
      { names: ['index.js'], confirm: true },
    ])
  } finally {
    await host.close()
  }
})

test('等待目录命令时可补充计划，限时授权可选且不会自动批准', async ({ page }) => {
  const url = 'conversations/guide'
  const host = await localHost(page, ({ url: path }) => {
    if (path === url)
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
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        fileScope: {
          state: 'selected',
          version: 1,
          root: { id: 'root', alias: '项目' },
          directories: [{ rootId: 'root', identity: 'dir', path: 'src', alias: '项目' }],
        },
        task: {
          taskId: 't',
          retryAvailable: false,
          status: 'waiting_permission',
          projectMode: 'verify',
          permission: {
            requestId: 'req',
            revision: 1,
            policyRevision: 1,
            callId: 'read',
            expiresAt: Date.now() + 60000,
            toolId: 'shell.read',
            purpose: '核对目录',
            resource: '项目/src',
            destination: '当前模型',
            onceOnly: true,
            shellRequest: true,
            reusableShell: true,
            arguments: JSON.stringify({ command: 'ls', stdin: '' }),
          },
        },
        project: { commands: [], changes: [], needsCheck: false, plan: { steps: ['检查目录'], completed: 0 } },
      }
    if (path === url + '/guidance') return { id: 'new', steps: ['检查目录'], note: '只检查源码' }
    if (path === url + '/requests' || path === url + '/audit') return []
  })
  try {
    await page.goto('http://localhost/?chat=guide')
    await expect(page.getByRole('button', { name: '信任此项目 24 小时' })).toBeEnabled()
    await page.getByText('调整计划与后续要求').click()
    await page.getByLabel('补充要求').fill('只检查源码')
    await page.getByText('更新后续步骤').click()
    await expect(page.getByText('已保存后续要求 · 查看或调整')).toBeVisible()
    expect(host.calls.find((c) => c.url === url + '/guidance')?.body).toEqual({
      previous: '',
      version: 1,
      taskId: 't',
      steps: ['检查目录'],
      note: '只检查源码',
    })
    expect(host.calls.some((c) => c.url === url + '/permission')).toBe(false)
  } finally {
    await host.close()
  }
})
