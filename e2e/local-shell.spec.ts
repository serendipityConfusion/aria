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
    await page.getByRole('button', { name: '任务', exact: true }).click()
    const inbox = page.getByRole('dialog', { name: '任务中心' })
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

test('本机项目浏览、Git 信任确认、逐段写回与任务预算', async ({ page }) => {
  const url = 'conversations/work'
  const state = { commands: [], changes: [], needsCheck: false }
  let project: import('../packages/contracts/index.js').ProjectStatus = {
    ...state,
    changes: [{ id: 'previous-task', name: 'older.txt' }],
    runSummary: { writes: [], checks: 1, failures: 0 },
    batches: [{ id: 'patch', count: 1, applied: false, skipped: 0 }],
  }
  const run = {
    taskId: 'queued',
    conversationId: 'job',
    active: true,
    paused: '',
    used: 23,
    elapsed: 2000,
    unknown: 0,
    tokens: 0,
    cost: 0,
    rate: 0,
    minutes: 0,
    priority: 0,
    revision: 0,
  }
  const host = await localHost(page, ({ url: path, body }) => {
    if (path === 'runs') return [run]
    if (path === 'conversations/job/control') {
      Object.assign(run, body)
      return run
    }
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
        messages: [{ seq: 1, role: 'user', content: '修改项目' }],
        events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
        lastEventSeq: 1,
        fileScope: {
          state: 'selected',
          version: 1,
          root: { id: 'root', alias: '项目' },
          directories: [{ rootId: 'root', identity: 'dir', path: 'src', alias: '项目' }],
        },
        task: { taskId: 't', retryAvailable: false, status: 'completed', projectMode: 'modify' },
        project,
      }
    if (path === 'shell/tools') return { managed: ['java/17', 'java/21', 'nvm/20'], tools: [] }
    if (path === 'shell/settings') return { path: 'brew', timeout: 90, env: {} }
    if (path === url + '/project') {
      const action = (body as { action: string }).action
      if (action === 'options' || action === 'save') return {}
      if (action === 'list') return { files: [{ path: 'README.md' }], truncated: false }
      if (action === 'read') return { text: '项目介绍' }
      if (action === 'git')
        return {
          head: '1234567890abcd',
          branch: 'main',
          remote: 'https://example.invalid/repo',
          cleanIndex: true,
          status: ' M a.txt',
          history: '初始化',
        }
      if (action === 'checkpoint')
        return { changes: [{ name: 'a.txt', before: 'a\nb\nc', after: 'a\nb\nC' }], digest: 'patch-digest' }
      if (action === 'rollback') {
        project = { ...state, needsCheck: true }
        return project
      }
      if (action === 'commit' || action === 'push') return { head: 'abcdef12345678' }
    }
    if (path === url + '/scratch/patch/preview')
      return {
        changes: [
          {
            name: 'a.txt',
            before: 'a\nb\nc',
            after: 'A\nb\nC',
            hunks: [
              { line: 1, before: 'a\n', after: 'A\n' },
              { line: 3, before: 'c', after: 'C' },
            ],
          },
        ],
        skipped: 0,
      }
    if (path === url + '/scratch/patch/apply') {
      project = {
        ...state,
        runSummary: { writes: ['a.txt'], checks: 0, failures: 0 },
        batches: [{ id: 'applied', count: 1, applied: true, skipped: 0 }],
      }
      return project
    }
    if (path === url + '/requests' || path === url + '/audit') return []
  })
  try {
    await page.goto('http://localhost/?chat=work')
    const directory = page.getByRole('button', { name: /会话读取目录 ·/ })
    const panel = page.getByRole('dialog', { name: '项目管理' })
    await expect(panel).toHaveCount(0)
    await expect(page.getByText('1 次文件变更')).toBeVisible()
    await expect(page.getByText('查看变更', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '撤销本轮' })).toHaveCount(0)
    await directory.click()
    await page.getByRole('button', { name: '项目管理', exact: true }).click()
    await expect(panel).toContainText('项目/src')
    expect(host.calls.filter((x) => x.url === url + '/project')).toHaveLength(0)
    await panel.getByRole('button', { name: '文件', exact: true }).click()
    await panel.getByRole('button', { name: 'README.md' }).click()
    await expect(panel).toContainText('项目介绍')
    await panel.getByRole('button', { name: 'Git', exact: true }).click()
    expect(host.calls.filter((x) => x.url === url + '/project')).toHaveLength(2)
    await panel.getByRole('button', { name: 'Git', exact: true }).click()
    expect(host.calls.filter((x) => x.url === url + '/project')).toHaveLength(2)
    await panel.getByText('信任并查看 Git').click()
    await expect(panel).toContainText('main · 1234567890')
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(directory).toBeFocused()
    await page.getByText('逐文件查看差异').click()
    await page.getByText(/逐段选择/).click()
    await page.getByRole('checkbox', { name: '第 3 行起' }).check()
    await page.getByRole('button', { name: /确认写回/ }).click()
    await expect
      .poll(() => host.calls.find((x) => x.url.endsWith('/patch/apply'))?.body)
      .toEqual({ confirm: true, names: ['a.txt'], selections: [{ name: 'a.txt', ids: [1] }] })
    await expect(page.getByText('已修改 1 个文件')).toBeVisible()
    await expect(page.locator('.task-changes')).toContainText('a.txt')
    await expect(page.getByText('查看撤销差异')).toBeHidden()
    await page.getByText('执行详情', { exact: true }).click()
    await expect(page.getByText('查看撤销差异')).toBeVisible()
    await page.getByText('执行详情', { exact: true }).click()
    await page.getByRole('button', { name: '查看变更', exact: true }).click()
    await expect(panel).toContainText('本轮保留的写回 · 1 项')
    await expect(panel.getByText('确认回滚')).toHaveCount(0)
    await panel.getByRole('button', { name: 'Git', exact: true }).click()
    await panel.getByText('信任并查看 Git').click()
    await panel.getByRole('button', { name: '任务检查点', exact: true }).click()
    const sent = (action: string) =>
      host.calls.filter((x) => x.url === url + '/project' && (x.body as { action: string }).action === action)
    await panel.getByText('提交本轮写回').click()
    expect(sent('commit')).toHaveLength(0)
    await panel.getByText('确认提交').click()
    await expect(panel).toContainText('已提交 abcdef12345678')
    expect(sent('commit')[0]?.body).toMatchObject({
      confirm: true,
      branch: 'main',
      head: '1234567890abcd',
      digest: 'patch-digest',
    })
    await panel.getByText('推送此提交').click()
    expect(sent('push')).toHaveLength(0)
    await panel.getByText('确认推送').click()
    await expect(panel).toContainText('已推送 abcdef12345678')
    expect(sent('push')[0]?.body).toMatchObject({
      confirm: true,
      branch: 'main',
      head: 'abcdef12345678',
      remote: 'https://example.invalid/repo',
    })
    await panel.getByRole('button', { name: '运行环境', exact: true }).click()
    await panel.getByLabel('java/17').check()
    await panel.getByLabel('java/21').check()
    await expect(panel.getByLabel('java/17')).not.toBeChecked()
    await panel.getByLabel('nvm/20').check()
    await panel.getByLabel('PATH 优先级').selectOption('system')
    await panel.getByLabel(/构建变量/).fill('CI=true')
    await panel.getByLabel(/允许构建副本/).check()
    await panel.getByText('保存项目设置').click()
    await expect(panel).toContainText('已保存')
    expect(sent('save')[0]?.body).toMatchObject({
      confirm: true,
      settings: { managed: ['java/21', 'nvm/20'], env: { CI: 'true' }, path: 'system', build: true },
    })
    await panel.getByRole('button', { name: '关闭项目管理' }).click()
    await page.setViewportSize({ width: 375, height: 812 })
    const rollback = page.getByRole('button', { name: '撤销本轮', exact: true })
    await rollback.click()
    await expect(panel.getByText('确认回滚')).toBeVisible()
    await expect(panel.getByText(/提交前请打开/)).toHaveCount(0)
    await expect(panel).toContainText('a.txt')
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await panel.getByRole('button', { name: '取消', exact: true }).click()
    expect(sent('rollback')).toHaveLength(0)
    await page.keyboard.press('Escape')
    await expect(rollback).toBeFocused()
    await rollback.click()
    await panel.getByText('确认回滚').click()
    await expect(panel).toContainText('已回滚')
    expect(sent('rollback').map((c) => c.body)).toEqual([
      { action: 'rollback', taskId: 't', version: 1, digest: 'patch-digest', confirm: true },
    ])
    await page.keyboard.press('Escape')
    await expect(rollback).toHaveCount(0)
    await expect(page.getByText('查看变更', { exact: true })).toHaveCount(0)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: '任务', exact: true }).click()
    await page.getByText('预算与优先级').click()
    await page.getByLabel('Token 上限').fill('1000')
    await page.getByText('保存预算').click()
    await expect.poll(() => run.tokens).toBe(1000)
  } finally {
    await host.close()
  }
})
