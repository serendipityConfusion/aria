import { openTaskSettings } from './settings.js'
import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'
import type { ChatSnapshot, ProjectCommand } from '../packages/contracts/index.js'
import { uncertainCommand } from '../packages/ui/src/chat/task-prompt.js'

test('只按当前任务最新命令判断回执，普通追问、运行中及旧结果不会误锁输入', () => {
  const command: ProjectCommand = { id: 'cmd', command: 'make test', state: 'pending', stale: false }
  const task = { taskId: 't', mode: 'general', skill: null, status: 'waiting_input', retryAvailable: false } as const
  const project = { needsCheck: false, changes: [], commands: [command] }
  const snapshot: ChatSnapshot = {
    task,
    project,
    events: [],
    messages: [{ seq: 1, role: 'assistant', content: '命令结果未知', time: new Date(0).toISOString() }],
    lastEventSeq: 0,
  }
  expect(uncertainCommand(snapshot)).toBe(command)
  expect(uncertainCommand({ ...snapshot, task: { ...task, status: 'running' } })).toBeUndefined()
  expect(uncertainCommand({ ...snapshot, project: { ...project, commands: [] } })).toBeUndefined()
  expect(
    uncertainCommand({
      ...snapshot,
      project: {
        ...project,
        commands: [
          { ...command, id: 'next', state: 'succeeded' },
          { ...command, state: 'unknown' },
        ],
      },
    }),
  ).toBeUndefined()
})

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
      if (++receipts === 1) throw Error('FILE_CHANGED')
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
    await expect(panel.getByRole('progressbar', { name: '计划进度' })).toHaveAttribute('value', '2')
    await expect(panel).toContainText('剩余 0 步')
    await expect(panel).toContainText('退出码 0')
    await expect(panel).toContainText('测试命令成功')
    await expect(panel).toContainText('最近验证')
    expect(receipts).toBe(0)
    await panel.getByRole('button', { name: '查看回执' }).click()
    await panel.getByRole('button', { name: '重新读取回执' }).click()
    await expect(panel).toContainText('PASS · example.test.ts')
    await panel.getByRole('button', { name: '收起回执' }).click()
    expect(receipts).toBe(2)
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
        project: {
          commands: [{ id: 'current', command: 'make test', state: 'unknown', result: '命令结果未知' }],
          changes: [],
        },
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
    await openTaskSettings(page)
    await expect(page.getByRole('button', { name: '项目任务模式，只测试' })).toBeVisible()
    await expect(panel).toContainText('make test')
    const status = page.getByRole('region', { name: '任务状态' })
    await expect(status).toContainText('命令回执未知')
    await expect(status).toContainText('make test')
    await expect(status.locator('.task-hint')).toBeInViewport()
    await expect(page.getByRole('button', { name: /^步数上限/ })).toBeDisabled()
    await expect(end).toBeInViewport()
    await expect(page.getByRole('button', { name: /重试当前步骤|继续执行/ })).toHaveCount(0)
    const sends = () => host.calls.filter((c) => c.url === path + '/messages').map((c) => c.body)
    expect(sends()).toHaveLength(0)
    const draft = page.locator('textarea').first()
    await draft.fill('先检查构建日志')
    await draft.press('Enter')
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    expect(sends()).toHaveLength(0)
    await end.click()
    await expect.poll(sends).toEqual([expect.objectContaining({ text: '/stop' })])
    await expect(end).toHaveCount(0)
    await openTaskSettings(page)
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
        events: [
          { seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } },
          { seq: 2, type: 'step.started', taskId: 'pending', stepId: 's', data: { phase: 'project.shell' } },
          { seq: 3, type: 'step.failed', taskId: 'pending', stepId: 's', data: { reason: 'TIMEOUT' } },
          { seq: 4, type: 'task.waiting_input', taskId: 'pending', data: { reason: 'TIMEOUT', retry: true } },
        ],
        project: { plan: { steps: ['修改', '测试'], completed: 1 }, commands: [], changes: [] },
        lastEventSeq: 4,
        task: { taskId: 'pending', status: 'waiting_input', retryAvailable: true, projectMode: 'modify' },
      }
    if (url.endsWith('/requests') || url.endsWith('/audit')) return []
  })
  try {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('http://localhost/?chat=' + id)
    await expect(button('重试当前步骤')).toBeEnabled()
    const bar = page.getByRole('region', { name: '任务状态' })
    await expect(bar).toContainText('项目命令失败')
    await expect(bar).toContainText('计划已完成 1/2')
    await expect(page.locator('.plan-meter')).toContainText('剩余 1 步')
    await expect(page.locator('.plan-meter')).toContainText('等待继续 · 测试')
    await expect(bar).toContainText('超时')
    await expect(page.locator('article .notice')).toHaveCount(0)
    await page.reload()
    await openTaskSettings(page)
    await button('项目任务模式，允许修改').click()
    await page.getByRole('button', { name: /^解释/ }).click()
    await expect(button('重试当前步骤')).toHaveCount(0)
    const count = () => host.calls.filter((c) => c.url.endsWith('/messages')).length
    const before = count()
    await button('恢复原模式以重试').click()
    await openTaskSettings(page)
    await expect(button('项目任务模式，允许修改')).toBeEnabled()
    await expect(button('重试当前步骤')).toBeEnabled()
    expect(count()).toBe(before)
  } finally {
    await host.close()
  }
})

test('授权目录清理后同步已选范围，保留有效目录和输入草稿', async ({ page }) => {
  const path = 'conversations/prune'
  const dirs = ['移走的目录', '保留的目录'].map((alias, i) => ({
    rootId: 'root' + i,
    alias,
    identity: 'identity' + i,
    path: '',
  }))
  let removed = false
  let removeLast = false
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        messages: [],
        events: [],
        lastEventSeq: 0,
        task: null,
        fileScope: removeLast
          ? { version: 3, state: 'revoked', pruned: true }
          : {
              version: removed ? 2 : 1,
              pruned: removed,
              state: 'selected',
              directories: removed ? dirs.slice(1) : dirs,
              root: { id: removed ? 'root1' : 'root0', alias: removed ? '保留的目录' : '移走的目录' },
              path: '',
            },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === 'devices') {
      removed = true
      return {
        revision: 3,
        available: true,
        device: { online: true, id: 'mac' },
        directoriesSupported: true,
        conversationDirectoriesSupported: true,
        multipleDirectoriesSupported: true,
        roots: removeLast ? [] : [{ id: 'root1', alias: '保留的目录', bound: true }],
      }
    }
  })
  try {
    await page.goto('http://localhost/?chat=prune')
    const trigger = page.getByRole('button', { name: /^会话读取目录/ })
    await expect(trigger).toContainText('2 个目录')
    const field = page.locator('.composer textarea')
    await field.fill('待发送的草稿')
    await trigger.click()
    const picker = page.getByRole('dialog', { name: '会话读取目录' })
    await expect(picker).toContainText('已选 · 1 个目录')
    await expect(picker).not.toContainText('移走的目录')
    await picker.getByRole('button', { name: '关闭目录选择' }).click()
    await expect(trigger).toContainText('保留的目录')
    removeLast = true
    await trigger.click()
    await expect(picker).toContainText('原目录已失效')
    await expect(picker).not.toContainText('保留的目录')
    await picker.getByRole('button', { name: '关闭目录选择' }).click()
    await expect(trigger).toContainText('目录失效')
    await expect(field).toHaveValue('待发送的草稿')
    expect(host.calls.some((c) => c.url === path + '/directory')).toBe(false)
  } finally {
    await host.close()
  }
})

test('授权目录清理后 Codex 立即刷新，不等待长轮询', async ({ page }) => {
  const id = crypto.randomUUID()
  const root = { id: 'old', alias: '资料' }
  const agent = {
    id,
    title: '授权测试',
    path: '/tmp/mock',
    scratch: true,
    updated: 1,
    settings: { model: 'mock', disabled: [] },
    model: 'mock',
    profile: 'local',
    status: 'idle',
    revision: 1,
    waiting: false,
    approvals: [],
    runId: '',
    entries: [],
    deviceTools: true,
    fileScope: {
      state: 'selected',
      version: 1,
      root,
      path: '旧目录',
      directories: [{ rootId: root.id, alias: root.alias, path: '旧目录', identity: 'original' }],
    },
  }
  let missing = false
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/poll') {
      if ((body as { revision: number }).revision !== -1) return null
      return missing ? { ...agent, revision: 2, fileScope: { state: 'revoked', version: 2, pruned: true } } : agent
    }
    if (url === 'devices') {
      missing = true
      return {
        device: { online: true, id: 'mac' },
        available: true,
        directoriesSupported: true,
        conversationDirectoriesSupported: true,
        roots: [{ ...root, bound: true }],
      }
    }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    await page.getByRole('button', { name: '会话读取目录 · 资料/旧目录' }).click()
    const dialog = page.getByRole('dialog', { name: '会话读取目录' })
    await expect(dialog).toContainText('原目录已失效')
    await expect(dialog).not.toContainText('旧目录')
    await expect(dialog).toContainText('资料')
    expect(host.calls.some((c) => c.url === 'agent/directory')).toBe(false)
  } finally {
    await host.close()
  }
})

test('授权目录清理在浏览中遇到失效目录时返回最新列表', async ({ page }) => {
  let changed = false
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations/browse') return { messages: [], events: [], lastEventSeq: 0, task: null }
    if (url.startsWith('conversations/browse/')) return []
    if (url === 'devices')
      return {
        revision: changed ? 2 : 1,
        available: true,
        device: { online: true, id: 'mac' },
        directoriesSupported: true,
        conversationDirectoriesSupported: true,
        multipleDirectoriesSupported: true,
        roots: (changed ? ['资料'] : ['test', '资料']).map((alias) => ({ id: alias, alias, bound: true })),
      }
    if (url === 'devices/directories') {
      changed = true
      throw Error('ROOT_CHANGED')
    }
  })
  try {
    await page.goto('http://localhost/?chat=browse')
    await page.getByRole('button', { name: /^会话读取目录/ }).click()
    const picker = page.getByRole('dialog', { name: '会话读取目录' })
    await picker.getByRole('button', { name: 'test' }).click()
    await expect(picker).toContainText('目录已移动或替换')
    await expect(picker.getByRole('button', { name: '资料' })).toBeEnabled()
    await expect(picker).not.toContainText('test')
    await picker.getByRole('button', { name: '资料' }).click()
    await expect(picker.getByRole('button', { name: /资料.*暂不可用/ })).toBeDisabled()
    await picker.getByRole('button', { name: '关闭目录选择' }).click()
    await page.getByRole('button', { name: /^会话读取目录/ }).click()
    await expect(picker.getByRole('button', { name: '资料' })).toBeEnabled()
  } finally {
    await host.close()
  }
})

for (const codex of [false, true]) {
  test((codex ? 'Codex' : '直连') + ' 新对话仅选择目录不创建会话，发送时才应用', async ({ page }) => {
    const id = crypto.randomUUID()
    const root = { id: 'root', alias: '资料', bound: true }
    const directory = { rootId: root.id, path: '', identity: 'identity' }
    const scope = { version: 1, state: 'selected', root, path: '', directories: [{ ...directory, alias: root.alias }] }
    const agent = {
      id,
      title: '目录草稿',
      path: '/tmp/mock',
      scratch: true,
      updated: 1,
      settings: { model: 'mock', disabled: [] },
      model: 'mock',
      profile: 'local',
      status: 'idle',
      revision: 1,
      waiting: false,
      approvals: [],
      runId: '',
      entries: [],
      deviceTools: true,
    }
    const host = await localHost(page, ({ url }) => {
      if (url === 'agent/list') return { available: true, items: [] }
      if (url === 'devices')
        return {
          revision: 3,
          available: true,
          device: { online: true, id: 'mac' },
          directoriesSupported: true,
          conversationDirectoriesSupported: true,
          multipleDirectoriesSupported: true,
          roots: [root],
        }
      if (url === 'devices/directories') return { names: [], more: false, identity: directory.identity }
      if (url === 'agent/create') return agent
      if (url === 'agent/directory') return { ...agent, revision: 2, fileScope: scope }
      if (url === 'agent/send') return { ...agent, revision: 3, fileScope: scope }
      if (url === 'agent/poll') return null
      if (url === 'conversations/directory') return { conversationId: id }
      if (url === 'conversations/' + id)
        return { messages: [], events: [], lastEventSeq: 0, task: null, fileScope: scope }
      if (url.startsWith('conversations/' + id + '/')) return []
    })
    try {
      if (codex)
        await page.addInitScript(() =>
          localStorage.setItem(
            'aria.model-choice.' + JSON.stringify(['mac', 'owner', '', 'main']),
            JSON.stringify({ version: 1, choice: { providerId: 'codex:local', model: '' } }),
          ),
        )
      await page.goto('http://localhost/')
      const trigger = page.getByRole('button', { name: /^会话读取目录/ })
      const field = page.locator('.composer textarea')
      const choose = async () => {
        await trigger.click()
        await page.getByRole('button', { name: '资料', exact: true }).click()
        const impact = page.locator('.picker-impact')
        await expect(impact.getByText(codex ? /按要求直接写入文本/ : /切换模型后沿用授权/)).toBeVisible()
        const privacy = impact.getByText(codex ? /移除授权不会清除/ : /绝对路径留在/)
        await expect(privacy).toBeHidden()
        await impact.getByText('授权范围与数据去向').click()
        await expect(privacy).toBeVisible()
        await page.getByRole('button', { name: '确认使用此目录' }).click()
        await expect(trigger).toContainText('资料')
      }
      await field.fill('count *')
      await choose()
      await expect(page.getByRole('button', { name: '了解项目', exact: true })).toBeVisible()
      await page.reload()
      await expect(trigger).toContainText('授权目录')
      await field.fill('count *')
      await choose()
      await expect(field).toHaveValue('count *')
      await expect(page).toHaveURL('http://localhost/')
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      await expect(trigger).toContainText('授权目录')
      await choose()
      const writes = () =>
        host.calls.filter(
          (c) =>
            c.method === 'POST' &&
            [
              'agent/create',
              'agent/directory',
              'agent/send',
              'conversations',
              'conversations/directory',
              'conversations/' + id + '/messages',
            ].includes(c.url),
        )
      expect(writes()).toEqual([])
      await field.fill('count *')
      await field.press('Enter')
      await expect
        .poll(() => writes().map((c) => c.url))
        .toEqual(
          codex
            ? ['agent/create', 'agent/directory', 'agent/send']
            : ['conversations/directory', 'conversations/' + id + '/messages'],
        )
      if (codex) {
        expect(writes()[1]?.body).toMatchObject({ change: { directory, version: 0 } })
        expect(writes()[2]?.body).toMatchObject({ revision: 2 })
      } else {
        expect(writes()[0]?.body).toMatchObject({ directory, version: 0 })
        expect(writes()[1]?.fileVersion).toBe(1)
      }
    } finally {
      await host.close()
    }
  })
}

for (const upgrade of ['verify', 'modify']) {
  test('自动模式授权一次并保留未发送草稿 · ' + upgrade, async ({ page }) => {
    const path = 'conversations/upgrade'
    const host = await localHost(page, ({ url }) => {
      if (url === path)
        return {
          conversationModel: {
            id: 'demo',
            name: '验收模型',
            profile: 'demo',
            model: 'demo',
            modelRouteId: 'test',
            destinations: [],
          },
          messages: [
            { seq: 1, role: 'user', content: '运行测试' },
            { seq: 2, role: 'assistant', content: '请确认模式' },
          ],
          events: [
            {
              seq: 1,
              taskId: 'task',
              type: 'task.waiting_input',
              data: { reason: 'PROJECT_MODE', upgrade, modePromptSeq: 2, fileVersion: 1 },
            },
          ],
          lastEventSeq: 1,
          task: { taskId: 'task', status: 'waiting_input', retryAvailable: false },
          fileScope: {
            state: 'selected',
            version: 1,
            root: { id: 'root', alias: '示例' },
            path: '',
            directories: [{ rootId: 'root', alias: '示例', path: '', identity: 'id' }],
          },
        }
      if (url === path + '/requests' || url === path + '/audit') return []
      if (url === path + '/messages') return { taskId: 'task', messageSeq: 3 }
    })
    try {
      await page.setViewportSize({ width: 360, height: 760 })
      await page.goto('http://localhost/?chat=upgrade')
      const group = page.getByRole('group', { name: '选择本任务权限' })
      await expect(group.getByText('结束任务')).toBeVisible()
      await openTaskSettings(page)
      await page.locator('.task-boundary summary').click()
      await expect(page.locator('.task-boundary')).toContainText('示例')
      await expect(page.locator('.task-boundary')).toContainText('选择本任务模式')
      await expect(page.locator('.task-boundary')).toContainText('禁止')
      expect(await group.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.locator('.task-boundary summary').click()
      const draft = page.getByRole('textbox', { name: '发送消息' })
      await draft.fill('未提交的草稿')
      await page.getByRole('tab', { name: /调用链路/ }).click()
      const pending = page.locator('.trace-pending-list').getByRole('button', { name: /选择本任务权限/ })
      await pending.press('Enter')
      await expect(group).toBeFocused()
      await expect(group).toBeInViewport()
      await expect(draft).toHaveValue('未提交的草稿')
      expect(host.calls.filter((c) => c.url === path + '/messages')).toHaveLength(0)
      await group.getByRole('button', { name: upgrade === 'verify' ? '只测试并继续' : '允许修改并继续' }).click()
      await expect
        .poll(() => host.calls.filter((c) => c.url === path + '/messages').map((c) => c.body))
        .toEqual([expect.objectContaining({ text: '继续', projectMode: upgrade, modePromptSeq: 2 })])
      await expect(draft).toHaveValue('未提交的草稿')
    } finally {
      await host.close()
    }
  })
}

for (const scenario of ['文件写入', '日程创建', '步数暂停', '日程核对']) {
  test('窄屏任务状态、定位与新消息保护 · ' + scenario, async ({ page }) => {
    const path = 'conversations/guard'
    const file = scenario === '文件写入'
    const paused = scenario === '步数暂停'
    const reconciling = scenario === '日程核对'
    const now = Date.now()
    const common = { callId: 'call', revision: 1, policyRevision: 1, expiresAt: now + 60000 }
    const state = file
      ? {
          status: 'waiting_permission',
          permission: {
            ...common,
            requestId: 'req',
            toolId: 'files.write',
            purpose: '更新',
            resource: 'app.txt',
            destination: '本机项目',
            onceOnly: true,
            writeDigest: 'digest',
            writePreview: {
              mode: 'replace',
              before: '前文🌊\r\n'.repeat(10000) + 'alpha\n尾部',
              after: '前文🌊\r\n'.repeat(10000) + 'beta\n尾部',
            },
          },
        }
      : paused
        ? { status: 'waiting_input', stepBudget: { used: 8, limit: 8, continueId: 'paused' } }
        : {
            status: reconciling ? 'reconciling' : 'waiting_confirmation',
            write: {
              ...common,
              manualAfter: now + 60000,
              device: 'Mac',
              calendar: '工作',
              title: '评审会',
              start: now + 200000,
              end: now + 3600000,
              phase: reconciling ? 'reconciling' : 'prepared',
            },
          }
    let sent = false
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
          messages: [{ seq: 1, role: 'user', content: '准备操作' }],
          events: [{ seq: 1, type: 'message.created', data: { messageSeq: 1, role: 'user' } }],
          lastEventSeq: sent ? 2 : 1,
          task: sent ? null : { ...state, taskId: 't', retryAvailable: false },
        }
      if (url === path + '/messages') {
        sent = true
        return { taskId: 'new', messageSeq: 2 }
      }
      if (url === path + '/requests' || url === path + '/audit') return []
    })
    try {
      await page.setViewportSize({ width: 320, height: 640 })
      await page.goto('http://localhost/?chat=guard')
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const box = page.getByRole('textbox', { name: '发送消息' })
      const posts = () =>
        host.calls.filter((c) => c.method === 'POST' && c.url.startsWith(path + '/') && c.url !== path + '/poll')
      const bar = page.locator('.step-pause')
      await expect(bar).toBeInViewport()
      await openTaskSettings(page)
      await expect(page.getByRole('button', { name: /^项目任务模式/ })).toBeDisabled()
      await expect(page.getByRole('button', { name: /^步数上限/ })).toBeEnabled({ enabled: paused })
      const settings = page.getByRole('group', { name: '任务设置' })
      await expect(settings).toHaveAccessibleDescription(paused ? /下一段步数/ : /确认请求/)
      expect(await settings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      if (!paused) {
        await expect(bar).toContainText(file ? 'app.txt' : 'Mac')
        await button(file ? '查看差异' : reconciling ? '前往核对' : '查看日程').click()
        await expect(page.locator('article [data-pending]')).toBeFocused()
      }
      if (file) {
        const diff = page.locator('.write-preview pre')
        await expect(diff).toContainText('第 10001 行起')
        await expect(diff.locator('del')).toHaveText('alpha')
        await expect(diff.locator('ins')).toHaveText('beta')
        await expect(diff).not.toContainText('尾部')
        await button('查看完整新内容').click()
        await expect(diff).toContainText('尾部')
        await page.locator('.write-preview').getByRole('button', { name: '查看差异' }).click()
      }
      if (reconciling) {
        await expect(bar).toContainText('只查询原调用')
        await expect(button('核对回执')).toBeVisible()
        await expect(box).toBeDisabled()
        expect(posts()).toHaveLength(0)
        return
      }
      await box.fill('保留草稿')
      await box.press('Enter')
      const dialog = page.getByRole('dialog')
      await expect(dialog).toContainText(file ? 'app.txt' : paused ? '结束暂停的任务' : '评审会')
      await expect(button('返回编辑')).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(box).toHaveValue('保留草稿')
      await expect(box).toBeFocused()
      await expect(bar).toBeVisible()
      expect(posts()).toHaveLength(0)
      await button('发送').click()
      await button('确认发送').click()
      await expect.poll(() => posts().length).toBe(1)
      expect(posts()[0]?.body).toMatchObject({ text: '保留草稿' })
      await expect(bar).toHaveCount(0)
      expect(posts()).toHaveLength(1)
    } finally {
      await host.close()
    }
  })
}

test('收藏和最近选择只定位目录，建议模式不发送或自动授权', async ({ page }) => {
  let device = 'mac'
  const root = { id: 'root', alias: '资料', bound: true }
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'devices')
      return {
        revision: 3,
        available: true,
        device: { online: true, id: device },
        directoriesSupported: true,
        conversationDirectoriesSupported: true,
        multipleDirectoriesSupported: true,
        roots: [root],
      }
    if (url === 'devices/directories') {
      const path = (body as { path: string }).path
      return { names: path ? [] : ['src'], more: false, identity: 'private-identity-' + path }
    }
  })
  try {
    await page.goto('http://localhost/')
    const trigger = page.getByRole('button', { name: /^会话读取目录/ })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await trigger.click()
    await button('资料').click()
    await button('src').click()
    await button('收藏目录').click()
    await button('关闭目录选择').click()
    await expect(trigger).toContainText('授权目录')
    await trigger.click()
    await button('收藏目录 · 资料/src').click()
    expect(host.calls.filter((c) => c.url === 'devices/directories')).toHaveLength(3)
    await button('取消收藏目录').click()
    await button('确认使用此目录').click()
    await trigger.click()
    await expect(button('最近选择 · 资料/src')).toBeVisible()
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.startsWith('aria.directories.'))
          .map((k) => localStorage[k])
          .join(''),
      ),
    ).not.toContain('private-identity')
    await button('清除最近选择').click()
    await expect(button('最近选择 · 资料/src')).toHaveCount(0)
    await button('关闭目录选择').click()
    const field = page.locator('.composer textarea')
    await field.fill('你好')
    await expect(page.locator('.mode-advice')).toHaveCount(0)
    await field.fill('只解释如何修复代码')
    await expect(page.locator('.mode-advice')).toContainText('只读')
    await field.fill('只运行测试')
    await expect(button('本轮使用「只测试」')).toBeVisible()
    await field.fill('修复代码')
    await expect(page.locator('.task-options>summary')).toContainText('自动')
    await button('本轮使用「允许修改」').click()
    await expect(page.locator('.task-options>summary')).toContainText('允许修改')
    await expect(field).toHaveValue('修复代码')
    expect(host.calls.filter((c) => c.url.startsWith('conversations') && c.method === 'POST')).toHaveLength(0)
    await trigger.click()
    await button('资料').click()
    await button('src').click()
    await button('收藏目录').click()
    await button('关闭目录选择').click()
    device = 'other'
    await trigger.click()
    await expect(button('资料')).toBeVisible()
    await expect(button('收藏目录 · 资料/src')).toHaveCount(0)
    await button('关闭目录选择').click()
    device = 'mac'
    await trigger.click()
    await button('取消收藏 · 资料/src').click()
    await expect(button('收藏目录 · 资料/src')).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('窄屏逐文件查看差异，筛选不缩小回滚范围，失败后只刷新检查点', async ({ page }) => {
  const changes = [
    { name: 'src/a.ts', before: 'old\nkeep\nend', after: 'new\nkeep\nnew end' },
    { name: 'src/b.ts', before: null, after: 'hello' },
  ]
  const actions: string[] = []
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'conversations/review')
      return {
        messages: [{ seq: 1, role: 'user', content: '修改项目' }],
        events: [],
        lastEventSeq: 1,
        fileScope: {
          state: 'selected',
          version: 1,
          root: { id: 'root', alias: '项目' },
          directories: [{ rootId: 'root', identity: 'dir', path: '', alias: '项目' }],
        },
        task: { taskId: 't', retryAvailable: false, status: 'completed', projectMode: 'modify' },
        project: {
          commands: [],
          changes: [],
          needsCheck: true,
          runSummary: { writes: changes.map((x) => x.name), checks: 0, failures: 0 },
        },
      }
    if (url === 'conversations/review/project') {
      const { action } = body as { action: string }
      actions.push(action)
      if (action === 'checkpoint') return { changes, digest: 'test' }
      throw Error('FILE_CHANGED')
    }
  })
  try {
    await page.setViewportSize({ width: 360, height: 740 })
    await page.goto('http://localhost/?chat=review')
    await page.getByRole('button', { name: '查看变更', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '项目管理' })
    await expect(panel.locator('del')).toHaveCount(2)
    await panel.getByText('下一文件').click()
    await expect(panel.locator('ins')).toHaveText('hello')
    await panel.getByLabel('筛选变更文件').fill('b.ts')
    await panel.getByText('撤销本轮').click()
    await expect(panel.getByRole('alert')).toContainText('src/a.ts')
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await panel.getByText('确认回滚').click()
    await panel.getByText('重新核对检查点').click()
    await expect(panel.getByText('撤销本轮')).toBeVisible()
    expect(actions).toEqual(['checkpoint', 'rollback', 'checkpoint'])
  } finally {
    await host.close()
  }
})
