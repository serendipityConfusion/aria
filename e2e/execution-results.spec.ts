import { expect, test } from '@playwright/test'
import type { ChatSnapshot, CodexSnapshot, ProjectCommand } from '../packages/contracts/index.js'
import { evidence, discrepancies } from '../packages/ui/src/trace/evidence.js'
import { projectDirect, projectCodex } from '../packages/ui/src/trace/project.js'
import { localHost } from './local-host.js'

const time = new Date(1000).toISOString()
const run = (id: string, check: 'test' | 'build', state: ProjectCommand['state'], stale = false): ProjectCommand => ({
  id,
  command: 'pnpm ' + check,
  check,
  state,
  stale,
  result: state === 'succeeded' ? '退出码 0' : '退出码 1',
})

function snapshot(content: string, commands: ProjectCommand[] = []): ChatSnapshot {
  const messages: ChatSnapshot['messages'] = [
    { role: 'user', seq: 1, content: '修改并测试', time },
    { role: 'assistant', seq: 2, content, time },
  ]
  const events = [
    { type: 'message.created', data: { messageSeq: 1, role: 'user' } },
    { type: 'turn.started', data: { through: 1 } },
    ...commands.flatMap(({ id }) => [
      { type: 'step.started', stepId: id, data: { phase: 'project.shell', commandId: id } },
      { type: 'step.completed', stepId: id, data: { action: 'call' } },
    ]),
    { type: 'message.created', data: { messageSeq: 2, role: 'assistant' } },
  ].map((e, i) => ({ ...e, seq: i + 1, time, taskId: 'task' }))
  const lastCheck = commands.at(-1)
  const failedCheck = commands.find((c) => c.state === 'failed')
  return {
    messages,
    events,
    task: null,
    lastEventSeq: events.length,
    project: {
      changes: [],
      commands: [...commands].reverse(),
      needsCheck: !!lastCheck?.stale,
      ...(lastCheck && { lastCheck }),
      ...(failedCheck && { failedCheck }),
    },
  }
}

function warnings(s: ChatSnapshot, undone = false) {
  const { answer, items } = evidence(s, projectDirect(s))
  return discrepancies(answer, items, undone)
}

test('缺少成功回执时提示核对，忽略否定、计划和代码示例', () => {
  expect(warnings(snapshot('已写入 a.ts，日程已创建，测试全部通过。'))).toEqual([
    '文件写入缺少对应回执',
    '创建日程缺少对应回执',
    '测试缺少对应回执',
  ])
  expect(warnings(snapshot('尚未测试通过。如果构建成功，计划发布。\n```\n测试通过\n```'))).toEqual([])
})

test('静态说明、预期和条件不构成执行声明，实际成功声明仍需回执', () => {
  for (const text of [
    '两条检查通过后，make test 才会成功。',
    '只有两条检查均通过，测试才会通过。',
    '预期结果：测试通过。若构建成功，则继续。',
    '测试通过的条件是端口为 8080。',
    '测试通过标准：两条 grep 均返回 0。',
    '测试通过时会退出 0，否则退出 2。',
    '未执行命令，不能保证测试通过。',
  ])
    expect(warnings(snapshot(text)), text).toEqual([])
  expect(warnings(snapshot('测试已通过。验证通过。'))).toEqual(['测试缺少对应回执', '检查缺少对应回执'])
})

test('泛称验证匹配本轮测试和构建，具体检查仍须独立回执', () => {
  const pass = { ...run('a', 'test', 'succeeded'), command: 'make test' }
  const build = { ...run('b', 'build', 'succeeded'), command: 'make build' }
  expect(warnings(snapshot('`make test` 验证通过，两项检查均通过。', [pass]))).toEqual([])
  expect(warnings(snapshot('构建成功，验证通过。', [build]))).toEqual([])
  expect(warnings(snapshot('测试验证通过。', [build]))).toEqual(['检查缺少对应回执'])
  expect(warnings(snapshot('类型检查通过，lint passed。', [pass]))).toEqual(['检查缺少对应回执'])
  expect(warnings(snapshot('`pnpm test` 验证通过。', [pass]))).toEqual(['检查缺少对应回执'])
  expect(warnings(snapshot('验证通过。', [{ ...pass, stale: true }]))).toEqual(['检查结果已过期，请重新验证'])
  expect(warnings(snapshot('检查通过。', [{ ...pass, state: 'failed' }, build]))).toEqual(['检查未成功'])
})

test('构建成功不覆盖测试失败，修改与撤销使旧结果过期，同命令重测成功后解除', () => {
  const failed = run('a', 'test', 'failed')
  const build = run('b', 'build', 'succeeded')
  const pass = run('c', 'test', 'succeeded')
  expect(warnings(snapshot('`make test` 通过', [pass]))).toEqual(['测试缺少对应回执'])
  expect(warnings(snapshot('`pnpm test` 通过', [pass]))).toEqual([])
  expect(warnings(snapshot('构建成功，测试通过', [failed, build]))).toEqual(['测试未成功'])
  expect(warnings(snapshot('测试通过', [{ ...pass, stale: true }]))).toEqual(['测试结果已过期，请重新验证'])
  expect(warnings(snapshot('测试通过', [failed, build, pass]))).toEqual([])
  expect(warnings(snapshot('测试通过', [pass]), true)).toEqual(['测试结果已过期，请重新验证'])
})

test('只匹配当前轮和目标文件，拒绝、取消与回执未知不能当作写入成功', () => {
  const s = snapshot('已写入 b.ts')
  const call = { callId: 'c', toolId: 'files.write' }
  const result = { seq: 3, taskId: 'task', time, type: 'tool.result', data: { ...call, status: 'succeeded' } }
  const file = {
    ...s,
    events: [...s.events.slice(0, 2), result],
    fileReceipts: [{ callId: 'c', name: 'a.ts', bytes: 1 }],
  }
  expect(warnings({ ...file, messages: snapshot('已写入说明.md').messages })).toEqual(['文件写入缺少对应回执'])
  expect(warnings(file)).toEqual(['文件写入缺少对应回执'])
  expect(warnings({ ...file, messages: snapshot('已写入 a.ts').messages })).toEqual([])
  expect(
    warnings({
      ...file,
      messages: [
        ...s.messages,
        { seq: 3, time, role: 'user', content: '继续' },
        { seq: 4, time, role: 'assistant', content: '已写入 a.ts' },
      ],
    }),
  ).toEqual(['文件写入缺少对应回执'])
  for (const [status, code, label] of [
    ['cancelled', 'CANCELLED', '未成功'],
    ['failed', 'WRITE_UNCERTAIN', '待核对'],
    ['failed', 'PERMISSION_DENIED', '未成功'],
  ]) {
    expect(
      warnings({
        ...file,
        messages: snapshot('已写入文件').messages,
        events: [...s.events.slice(0, 2), { ...result, data: { ...call, status, code } }],
      }),
    ).toEqual(['文件写入' + label])
  }
})

test('Codex 不从旧轮或子代理借用成功结果，后续变更令测试过期', () => {
  const s: CodexSnapshot = {
    id: 'c',
    title: '',
    path: '',
    updated: 1,
    waiting: false,
    model: 'mock',
    runId: 'u',
    revision: 1,
    truncated: false,
    status: 'completed',
    approvals: [],
    entries: [
      { id: 'u', kind: 'user', title: '', text: '修改' },
      { id: 'cmd', kind: 'command', title: 'pnpm test', text: '', status: '退出码 0' },
      { id: 'write', kind: 'file', title: '修改文件', text: 'update main.ts', status: 'completed' },
      { id: 'sub', kind: 'command', title: 'pnpm test', text: '', agent: 'worker', status: '退出码 0' },
      { id: 'reply', kind: 'answer', title: '', text: '测试通过' },
    ],
  }
  const { items, answer } = evidence(s, projectCodex(s))
  expect(discrepancies(answer, items)).toEqual(['测试结果已过期，请重新验证'])
})

test('主动拒绝写入后显示未写入，同任务后续权限错误仍提示检查设置', async ({ page }) => {
  const id = 'decline-write'
  const base = snapshot('')
  const s = { ...base, messages: base.messages.slice(0, 1), events: base.events.slice(0, 2) }
  const call = { callId: 'write', toolId: 'files.write' }
  for (const stepId of ['declined', 'blocked']) {
    const add = (type: string, data: Record<string, unknown>) =>
      s.events.push({ type, data, stepId, taskId: 'task', seq: s.events.length + 1, time })
    add('step.started', { phase: 'decision' })
    if (stepId === 'declined') {
      add('tool.call', call)
      add('permission.requested', call)
      add('permission.decided', { callId: call.callId, choice: 'deny' })
      add('tool.result', { ...call, status: 'failed', code: 'PERMISSION_DENIED' })
    }
    add('step.failed', { reason: 'PERMISSION_DENIED' })
  }
  s.lastEventSeq = s.events.length
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations/' + id) return s
    if (url.endsWith('/requests') || url.endsWith('/audit')) return []
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    await expect(page.getByText('已拒绝本次写入，文件未修改', { exact: true })).toBeVisible()
    await expect(page.getByText('工具未绑定或当前权限不允许，请检查设置', { exact: true })).toHaveCount(1)
  } finally {
    await host.close()
  }
})

test('窄屏从结果直达失败命令链路，保留草稿，不派发操作', async ({ page }) => {
  const id = 'receipt-match'
  const path = 'conversations/' + id
  const s = snapshot('测试通过', [run('test-command', 'test', 'failed')])
  const host = await localHost(page, ({ url }) => {
    if (url === path) return s
    if (url === path + '/requests' || url === path + '/audit') return []
  })
  try {
    await page.setViewportSize({ width: 375, height: 720 })
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '项目执行' })
    await expect(panel).toContainText('回复与回执可能不一致')
    await expect(panel).toContainText('测试未成功')
    const draft = page.locator('textarea').first()
    await draft.fill('保留这份草稿')
    await panel.getByRole('button', { name: '查看链路' }).click()
    const detail = page.getByRole('region', { name: '事件详情' })
    await expect(detail).toContainText('退出码 1')
    await page.getByRole('tab', { name: '对话', exact: true }).click()
    await expect(draft).toHaveValue('保留这份草稿')
    expect(host.calls.some((c) => c.method === 'POST' && c.url.startsWith(path + '/commands/'))).toBe(false)
  } finally {
    await host.close()
  }
})

test('同轮不同任务、同名不同目录、其他验证命令均不能替代目标回执', () => {
  const s = snapshot('已写入 lib/main.ts。测试通过', [run('build', 'build', 'succeeded')])
  const file = {
    seq: 6,
    time,
    taskId: 'task',
    type: 'tool.result',
    data: { toolId: 'files.write', callId: 'write', status: 'succeeded' },
  }
  const view = {
    ...s,
    events: [...s.events, file],
    project: { ...s.project!, changes: [{ id: 'new', name: 'src/main.ts', callId: 'write' }] },
  }
  expect(warnings(view)).toEqual(['文件写入缺少对应回执', '测试缺少对应回执'])
  expect(warnings({ ...view, messages: snapshot('已写入 src/main.ts').messages })).toEqual([])
  expect(
    warnings({
      ...s,
      events: s.events.map((e) => (e.type === 'message.created' ? { ...e, taskId: 'other' } : e)),
      messages: snapshot('构建成功').messages,
    }),
  ).toEqual(['构建缺少对应回执'])
})

test('日程核对前、取消和核对成功三种结果分别展示，查看详情和刷新不重复派发', async ({ page }) => {
  const id = 'calendar-results'
  const path = 'conversations/' + id
  const s = snapshot('日程已创建。')
  const call = { toolId: 'calendar.create', callId: 'calendar' }
  const sequence: { type: string; data: Record<string, unknown> }[] = [
    { type: 'tool.call', data: call },
    { type: 'write.reconciling', data: call },
  ]
  const host = await localHost(page, ({ url }) => {
    if (url === path) {
      const events = [
        ...s.events.slice(0, 2),
        ...sequence.map((event, i) => ({ ...event, time, seq: i + 3, taskId: 'task', stepId: 'calendar' })),
        { ...s.events[2]!, seq: sequence.length + 3 },
      ]
      return { ...s, events, lastEventSeq: events.length }
    }
    if (url === path + '/requests' || url === path + '/audit') return []
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '执行结果' })
    await expect(panel).toContainText('日程待核对')
    await expect(panel).toContainText('回复与回执可能不一致')
    await panel.getByRole('button', { name: '查看链路 · 创建日程' }).click()
    await expect(page.getByRole('region', { name: '事件详情' })).toContainText('日程待核对')
    sequence.splice(1, 1, { type: 'tool.result', data: { ...call, status: 'cancelled', code: 'CANCELLED' } })
    await page.reload()
    await expect(panel).toContainText('已取消')
    await expect(panel).toContainText('创建日程未成功')
    sequence.splice(
      1,
      1,
      { type: 'write.reconciled', data: call },
      { type: 'tool.result', data: { ...call, status: 'succeeded', code: 'OK' } },
    )
    await page.reload()
    await expect(panel).toContainText('已核对结果')
    await expect(panel).not.toContainText('回复与回执可能不一致')
    expect(
      host.calls.filter((c) => c.method === 'POST' && (c.url === path + '/actions' || c.url === path + '/messages')),
    ).toEqual([])
  } finally {
    await host.close()
  }
})

test('文件撤销后按调用编号更新结果，刷新后不再显示写入成功', async ({ page }) => {
  const id = 'file-results'
  const path = 'conversations/' + id
  const s = snapshot('已写入 main.ts')
  const call = { callId: 'c', toolId: 'files.write' }
  const events = [
    ...s.events.slice(0, 2),
    { type: 'tool.result', data: { ...call, status: 'succeeded' }, seq: 3, time, taskId: 'task' },
    { ...s.events[2]!, seq: 4 },
  ]
  let undone = false
  const host = await localHost(page, ({ url }) => {
    if (url === path)
      return {
        ...s,
        events,
        lastEventSeq: 4,
        task: { taskId: 'task', retryAvailable: false, status: 'completed', projectMode: 'modify' },
        fileScope: {
          state: 'selected',
          version: 1,
          root: { id: 'root', alias: '项目' },
          directories: [{ rootId: 'root', identity: 'dir', path: '', alias: '项目' }],
        },
        fileReceipts: [{ callId: 'c', name: 'main.ts', bytes: 10 }],
        project: {
          ...s.project,
          needsCheck: true,
          runSummary: { writes: undone ? [] : ['main.ts', 'main.ts'], checks: 0, failures: 0 },
          changes: undone ? [] : [{ id: 'change', callId: 'c', name: 'main.ts' }],
          undoneCalls: undone ? ['c'] : [],
        },
      }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/changes/change/preview') return { mode: 'replace', before: 'old', after: 'new' }
    if (url === path + '/changes/change/undo') {
      undone = true
      return {}
    }
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    const panel = page.getByRole('region', { name: '执行结果' })
    await expect(page.getByText('已修改 1 个文件')).toBeVisible()
    await expect(page.locator('.task-changes p')).toHaveText('main.ts')
    await expect(page.getByText('待验证', { exact: true })).toBeVisible()
    await expect(panel).toBeHidden()
    const reply = s.messages[1]!
    reply.content = '已写入 main.ts，测试已通过。'
    await page.reload()
    await expect(panel.getByText(/测试缺少对应回执/)).toBeVisible()
    await expect(page.locator('.task-records')).not.toHaveAttribute('open', '')
    reply.content = '已写入 main.ts'
    await page.reload()
    await page.getByText('执行详情', { exact: true }).click()
    await expect(panel).toContainText('写入成功')
    await page.getByText('1 次文件变更').click()
    await page.getByRole('button', { name: /查看差异/ }).click()
    await page.getByRole('button', { name: '撤销此次修改' }).click()
    await expect(panel).toContainText('已撤销')
    await page.reload()
    await expect(panel).toContainText('已撤销')
    await expect(panel).not.toContainText('写入成功')
    expect(host.calls.filter((c) => c.url === path + '/changes/change/undo')).toHaveLength(1)
  } finally {
    await host.close()
  }
})

test('交接首发等待、未知和失败不能证明成功，已送达仅证明首发，旧交接不混入', () => {
  const s = snapshot('交接已完成')
  const link = {
    handoffId: 'transfer',
    from: { engine: 'direct', conversationId: 'chat' },
    to: { engine: 'codex', conversationId: 'target' },
    status: 'departed',
    strategy: 'summary',
    contextChars: 4,
    truncated: false,
    createdAt: 2000,
    updatedAt: 3000,
  } as const
  for (const delivery of ['ready', 'bound', 'unknown'] as const) {
    expect(warnings({ ...s, handoffs: [{ ...link, delivery }] })).toEqual(['交接待核对'])
  }
  expect(warnings({ ...s, handoffs: [{ ...link, status: 'failed' }] })).toEqual(['交接未成功'])
  expect(warnings({ ...s, handoffs: [{ ...link, delivery: 'sent' }] })).toEqual([])
  expect(warnings({ ...s, handoffs: [{ ...link, delivery: 'sent', createdAt: 10 }] })).toEqual(['交接缺少对应回执'])
  const old = snapshot('测试通过', [run('old', 'test', 'succeeded')])
  const events = old.events.map((e) => (e.type === 'step.started' ? { ...e, data: { phase: 'project.shell' } } : e))
  const view = { ...old, events }
  expect(warnings(view)).toEqual(['测试缺少对应回执'])
  expect(projectDirect(view).find((row) => row.kind === 'step')).toMatchObject({ state: 'info', status: '未关联回执' })
})

test('项目命令可从发起模型进入参数和结果，只有打开结果才读取对应回执', async ({ page }) => {
  const id = 'project-trace'
  const path = 'conversations/' + id
  const data = snapshot('检查已结束', [run('cmd', 'test', 'failed')])
  const view = {
    ...data,
    events: data.events.map((e) =>
      e.type === 'step.started' ? { ...e, data: { ...e.data, requestId: 'accepted' } } : e,
    ),
  }
  const host = await localHost(page, ({ url }) => {
    if (url === path) return view
    if (url === path + '/audit') return []
    if (url === path + '/requests')
      return ['discarded', 'accepted'].map((requestId) => ({
        requestId,
        startedAt: time,
        profileId: 'fixture',
        destination: 'local',
        model: requestId,
        stepId: 'cmd',
        status: 'succeeded',
        action: 'call',
        attempt: 1,
        purpose: 'decision',
        messageSeqs: [1],
        toolVersions: ['project.shell@1'],
        resultRefs: [],
      }))
    if (url === path + '/commands/cmd/receipt') return { output: '退出码 1\nFAIL · file.test.ts' }
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const detail = panel.getByRole('region', { name: '事件详情' })
    const rows = panel.locator('.trace-row')
    const commands = () => host.calls.filter((c) => c.url.startsWith(path + '/commands/'))
    await panel.getByRole('button', { name: '交互', exact: true }).click()
    await expect(rows.filter({ hasText: '项目命令' })).toHaveCount(1)
    await rows.filter({ hasText: 'discarded' }).click()
    await expect(detail).not.toContainText('调用工具 · project.shell')
    await rows.filter({ hasText: 'accepted' }).click()
    await detail.getByRole('button', { name: /调用工具 · project.shell/ }).click()
    await expect(detail.getByRole('button', { name: '参数', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('pnpm test')
    await expect(detail).toContainText('accepted')
    await expect(detail).not.toContainText('discarded')
    expect(commands()).toHaveLength(0)
    await detail.getByRole('button', { name: '结果', exact: true }).click()
    await expect(detail).toContainText('FAIL · file.test.ts')
    await expect(detail.locator('.trace-inspector')).not.toContainText('pnpm test')
    expect(commands().map((c) => c.url)).toEqual([path + '/commands/cmd/receipt'])
  } finally {
    await host.close()
  }
})
