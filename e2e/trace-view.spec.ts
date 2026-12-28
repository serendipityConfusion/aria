import { localHost } from './local-host.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { splitTurnTime } from '../packages/ui/src/trace/turn-timing.js'
import { taskPrompt } from '../packages/ui/src/chat/task-prompt.js'
import { approvalTitle, turnTitle } from '../packages/ui/src/trace/display.js'
import { expect, test } from '@playwright/test'
import { chart, elapsed, filterEvents, formatDuration, relationTiming } from '../packages/ui/src/trace/timeline.js'
import type { TraceEvent } from '../packages/ui/src/trace/types.js'

const tool: TraceEvent = {
  id: 'one',
  kind: 'tool',
  turn: '1',
  title: '读取',
  subject: '研发周报.md',
  status: '重试成功',
  state: 'succeeded',
  isTool: true,
  issue: true,
  toolId: 'files.read',
  code: 'TIMEOUT',
  summary: '私有内容',
}
const events: TraceEvent[] = [
  { ...tool, start: 0, duration: 1299 },
  { ...tool, id: 'two', start: 900, duration: 500, issue: false },
  { ...tool, id: 'three', turn: '2', start: 3000, duration: 250 },
  { ...tool, id: 'four', turn: '2', start: 3050, kind: 'permission', isTool: false },
]

test('链路汇总不重复计入并行耗时，明确区分未记录和零值', () => {
  expect(elapsed(events)).toBe(1650)
  expect(elapsed([tool])).toBeUndefined()
  expect(elapsed([{ ...tool, start: 0, duration: 0 }])).toBe(0)
  expect(formatDuration(0)).toBe('0 ms')
  expect(formatDuration()).toBe('未记录')
  expect(formatDuration(1299)).toBe('1.30 s')
  const timed = chart(events, true)
  const instant = chart([{ ...tool, start: 10, duration: 0 }], true)
  expect(instant.width).toBe(0)
  expect(instant.percent(10)).toBe('0%')
  expect(timed.spans).toHaveLength(3)
  expect(timed.width).toBe(3250)
  expect(timed.boundaries.get('2')).toBe(3000)
  const ordered = chart(events, false)
  expect(ordered.spans.map((span) => span.end - span.start)).toEqual([1, 1, 1, 1])
  expect(ordered.boundaries.get('2')).toBe(2)
})

test('仅比较有明确关联的完整区间，重叠时间按交集计算', () => {
  const parent = { ...tool, start: 100, duration: 1000 }
  const child = { ...tool, id: 'next', refs: [parent.id], start: 1200, duration: 200 }
  expect(relationTiming(parent, child)?.label).toBe('间隔 100 ms')
  expect(relationTiming(parent, { ...child, start: 1100, duration: 0 })?.label).toBe('间隔 0 ms')
  expect(relationTiming(parent, { ...child, start: 1050 })?.label).toBe('重叠 50 ms')
  expect(relationTiming(parent, { ...child, start: 200 })?.label).toBe('重叠 200 ms')
  expect(relationTiming(parent, { ...child, refs: [] })).toBeUndefined()
  expect(relationTiming(parent, { ...child, start: 0, duration: 20 })).toBeUndefined()
  expect(relationTiming(parent, { ...child, duration: undefined })).toBeUndefined()
  expect(relationTiming(parent, { ...child, start: NaN })).toBeUndefined()
  expect(relationTiming({ ...parent, duration: -1 }, child)).toBeUndefined()
})

test('链路按请求定位多张审批卡，保留草稿和回答，只有明确提交才处理对应请求', async ({ page }) => {
  const id = '291ae784-fba1-4bac-95b8-0618587bf65f'
  const question = {
    title: 'Codex 需要补充信息',
    detail: '仅在审批卡展示',
    toolEntryId: 'test',
    questions: [{ label: '要运行哪些测试？', options: [] }],
  }
  const agent = {
    id,
    title: '验证项目',
    path: '',
    status: 'running',
    model: 'mock',
    updated: 1000,
    waiting: true,
    revision: 1,
    calendar: { phase: 'dispatching', callId: 'cal', title: '同步', start: 1000, end: 61000, expiresAt: 90000 },
    approvals: [
      { ...question, key: 'a', agent: '客户端' },
      { ...question, key: 'b', agent: '服务端' },
    ],
    entries: [
      { id: 'user', kind: 'user', title: '', text: '验证项目' },
      { id: 'test', kind: 'command', title: 'build', text: '', status: 'inProgress' },
    ],
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/poll') return agent
    if (url === 'agent/models') return { provider: 'mock', models: [] }
    if (url === 'agent/decide') {
      const request = agent.approvals.pop()!
      agent.entries.push({ id: request.key, kind: 'approval', title: request.title, text: '', status: '已提交' })
      agent.revision++
      return agent
    }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    const draft = page.getByRole('textbox', { name: '发送消息' })
    const tab = page.getByRole('tab', { name: /调用链路/ })
    const list = page.getByRole('group', { name: '待处理事项' })
    const detail = page.getByRole('region', { name: '事件详情' })
    const card = (agent: string) => page.getByRole('group', { name: agent + ' · ' + question.title })
    const decisions = () => host.calls.filter((c) => c.url === 'agent/decide').map((c) => c.body)
    await expect(page.locator('.calendar-card')).toBeVisible()
    await draft.fill('稍后发送')
    await card('客户端').getByLabel('要运行哪些测试？').fill('单元测试')
    await tab.click()
    await expect(list.getByRole('button')).toHaveCount(2)
    await expect(list).not.toContainText('仅在审批卡展示')
    await expect(list).not.toContainText('要运行哪些测试')
    await page.setViewportSize({ width: 375, height: 667 })
    await list.getByRole('button', { name: /服务端/ }).press('Enter')
    await expect(card('服务端')).toBeFocused()
    await expect(card('服务端').locator('strong')).toBeInViewport({ ratio: 1 })
    await card('服务端').getByLabel('要运行哪些测试？').fill('集成测试')
    await expect(page.getByRole('button', { name: '提交回答' })).toHaveCount(1)
    await page.getByRole('button', { name: '上一项' }).click()
    await expect(card('客户端').getByLabel('要运行哪些测试？')).toHaveValue('单元测试')
    await page.getByRole('button', { name: '下一项' }).click()
    await expect(card('服务端').getByLabel('要运行哪些测试？')).toHaveValue('集成测试')
    await tab.click()
    await page.locator('.trace-row').filter({ hasText: 'build' }).click()
    await expect(detail.getByRole('button', { name: /定位到卡片/ })).toHaveCount(2)
    await detail.getByRole('button', { name: /定位到卡片.*客户端/ }).click()
    await expect(card('客户端')).toBeFocused()
    await expect(card('客户端').getByLabel('要运行哪些测试？')).toHaveValue('单元测试')
    await tab.click()
    await detail.getByRole('button', { name: '返回列表' }).click()
    await page
      .locator('.trace-row')
      .filter({ hasText: '服务端 · ' + question.title })
      .click()
    await expect(detail.getByRole('button', { name: /定位到卡片/ })).toHaveCount(1)
    await detail.getByRole('button', { name: /定位到卡片.*服务端/ }).click()
    await expect(card('服务端')).toBeFocused()
    await expect(card('服务端').getByLabel('要运行哪些测试？')).toHaveValue('集成测试')
    await expect(draft).toHaveValue('稍后发送')
    expect(decisions()).toEqual([])
    await card('服务端').getByRole('button', { name: '提交回答' }).click()
    await expect(card('服务端')).toHaveCount(0)
    await expect(page.getByRole('group', { name: '切换待处理事项' })).toHaveCount(0)
    expect(decisions()).toMatchObject([{ key: 'b', accept: true, answers: ['集成测试'] }])
    await expect(card('客户端').getByLabel('要运行哪些测试？')).toHaveValue('单元测试')
    await tab.click()
    await expect(list.getByRole('button')).toHaveCount(1)
    await expect(list).not.toContainText('服务端')
    await expect(detail).toContainText('已提交')
    await expect(detail.getByRole('button', { name: /定位到卡片/ })).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('对话与调用链路区分工具耗时、授权间隔和时间跨度，筛选保留原比例', async ({ page }) => {
  const id = '38c26430-e755-4834-b2f9-16b445bd1379'
  const agent = {
    id,
    title: '检查项目',
    path: '',
    status: 'idle',
    model: 'mock',
    updated: 1000,
    waiting: false,
    revision: 1,
    approvals: [],
    entries: [
      { id: 'user', kind: 'user', title: '', text: '检查项目' },
      {
        id: 'approval',
        kind: 'approval',
        title: '批准构建',
        text: '',
        toolEntryId: 'build',
        status: '已允许',
        startedAtMs: 0,
        durationMs: 250,
      },
      {
        id: 'build',
        kind: 'command',
        title: 'build',
        text: 'ok',
        status: '退出码 0',
        startedAtMs: 400,
        durationMs: 600,
      },
      { id: 'lint', kind: 'command', title: 'lint', text: 'ok', status: '退出码 0', startedAtMs: 700, durationMs: 300 },
    ],
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/poll') return agent
    if (url === 'agent/models') return { provider: 'mock', models: [] }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    const group = page.locator('article .tool-group')
    await expect(group.locator(':scope > summary .tool-duration')).toHaveText('工具 600 ms')
    await group.locator('summary').first().click()
    await expect(group.locator('.tool-row .tool-duration')).toHaveText(['600 ms', '300 ms'])
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const button = (name: string) => panel.getByRole('button', { name, exact: true })
    await expect(panel.locator('.trace-stats')).toContainText('耗时 850 ms')
    await expect(panel.locator('.trace-scale')).toHaveCount(0)
    await button('按耗时').click()
    await expect(panel.locator('.trace-scale span').last()).toHaveText('1.00 s')
    await expect(panel.locator('.trace-caption')).toContainText('未覆盖 150 ms')
    const rails = panel.getByRole('toolbar', { name: /调用时间线/ })
    const area = await rails.boundingBox()
    if (!area) throw Error('NO_TIMELINE')
    await page.mouse.move(area.x + area.width / 4, area.y + 8)
    await page.mouse.down()
    await page.mouse.move(area.x + area.width * 0.75, area.y + 8, { steps: 5 })
    await page.mouse.up()
    await expect(panel.locator('.trace-caption')).toContainText(/已选时长 (49[89]|50[012]) ms/)
    await button('清除选区').click()
    const search = panel.getByRole('searchbox')
    await search.fill('lint')
    await expect(panel.locator('.trace-row')).toHaveCount(1)
    expect(await panel.locator('.trace-meter i').evaluate((el) => el.style.width)).toBe('50%')
    await search.clear()
    const row = panel.locator('.trace-row').filter({ hasText: 'build' })
    await expect(row).toContainText('间隔 150 ms')
    await row.click()
    await button('计时').click()
    await expect(panel.locator('.trace-inspector')).toContainText(/\.400/)
    const split = panel.getByRole('region', { name: '耗时拆分' })
    await expect(split).toContainText('原生耗时 600 ms')
    await expect(split).toContainText(/授权等待.*250 ms/)
    await expect(split).not.toContainText('重试等待')
    const relation = panel.locator('.trace-relations button')
    await expect(relation).toContainText('间隔 150 ms')
    await relation.click()
    await expect(relation).toContainText('build')
    await expect(relation).toContainText('间隔 150 ms')
  } finally {
    await host.close()
  }
})

test('设备工具的链路色条和详情按实测分段，授权另列，筛选不加载所有工具明细', async ({ page }) => {
  const id = 'tool-timing'
  const path = 'conversations/' + id
  const title = '搜索文件'
  const time = (ms: number) => new Date(ms).toISOString()
  const call = { toolId: 'files.search', callId: 'search' }
  const events = [
    { time: time(0), type: 'turn.started', data: { through: 1 } },
    { time: time(0), type: 'tool.call', data: call },
    { time: time(0), type: 'permission.requested', data: call },
    { time: time(450), type: 'permission.decided', data: { ...call, choice: 'once' } },
    { time: time(500), type: 'tool.attempt', data: { ...call, attempt: 1 } },
    { time: time(540), type: 'device.accepted', data: { ...call, attempt: 1 } },
    { time: time(740), type: 'tool.retry', data: { ...call, attempt: 1, delayMs: 1000, code: 'TIMEOUT' } },
    { time: time(1860), type: 'tool.attempt', data: { ...call, attempt: 2 } },
    { time: time(1920), type: 'device.accepted', data: { ...call, attempt: 2 } },
    { time: time(2140), type: 'tool.result', data: { ...call, attempt: 2, status: 'succeeded', code: 'OK' } },
    { time: time(2140), type: 'step.completed', data: { action: 'call' } },
  ].map((e, index) => ({ ...e, seq: index + 1, taskId: 'task', stepId: index ? 'step' : undefined }))
  const messages = [{ seq: 1, role: 'user', content: title, time: time(0) }]
  const host = await localHost(page, async ({ url }, forward) => {
    if (url === 'conversations') return [{ conversationId: id, title }]
    if (url === path) return { messages, events, lastEventSeq: events.length, task: null }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url.startsWith(path + '/poll')) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return { page: [], notices: [], preview: null, mark: 'ready' }
    }
    if (url === path + '/tools/search')
      return {
        ...call,
        status: 'succeeded',
        target: 'device',
        policy: { maxRetries: 1, dispatchTimeoutMs: 5000, executionTimeoutMs: 30000 },
        attempts: [
          { attempt: 1, startedAt: time(500), durationMs: 240, code: 'TIMEOUT' },
          { attempt: 2, startedAt: time(1860), durationMs: 280, code: 'OK' },
        ],
      }
    return forward()
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const button = (name: string) => panel.getByRole('button', { name, exact: true })
    await button('按耗时').click()
    await button('工具').click()
    const row = button('files.search 调用明细')
    await expect(row).toContainText('1.64 s')
    await expect(row).toHaveAccessibleDescription(/重试等待 1.12 s/)
    await expect(panel.locator('.trace-stats')).toContainText('耗时 2.09 s')
    await expect(panel.locator('.trace-rails [data-phase="重试等待"]')).toBeVisible()
    await expect(row.locator('.trace-segments b')).toHaveCount(5)
    const loads = () => host.calls.filter(({ url }) => url.includes('/tools/'))
    expect(loads()).toHaveLength(0)
    await row.click()
    const split = panel.getByRole('region', { name: '耗时拆分' })
    await expect(split).toContainText(/派发等待100 ms.*执行尝试420 ms.*重试等待1.12 s/)
    await expect(split).toContainText(/授权等待.*450 ms/)
    await page.setViewportSize({ width: 375, height: 812 })
    await button('计时').click()
    await expect(split).toBeInViewport({ ratio: 1 })
    await expect(split).toContainText('重试等待 · 68%')
    await expect(panel).toContainText('计划等待 1.00 s 后重试')
    expect(loads()).toHaveLength(1)
    await button('返回列表').click()
    await button('步骤').click()
    await panel.locator('.trace-row').click()
    await expect(panel.locator('.progress > button')).toContainText('本机检索 · 已完成')
    await expect(panel.locator('.progress')).toContainText('计划等待 1.00 s 后重试')
  } finally {
    await host.close()
  }
})

test('拖选按相交范围匹配，组合类型、异常和搜索，不检索工具正文', () => {
  const { spans } = chart(events, true)
  const range = { start: 1000, end: 1100 }
  expect([...filterEvents(events, spans, range, '全部', false, '')]).toEqual(['one', 'two'])
  for (const term of [' files.Read ', '研发周报', 'timeout']) {
    expect([...filterEvents(events, spans, range, '工具', true, term)]).toEqual(['one'])
  }
  expect([...filterEvents(events, spans, null, '授权', false, '')]).toEqual(['four'])
  expect([...filterEvents(events, spans, null, '全部', false, '私有内容')]).toEqual([])
})

test('恢复后仍能通过重试错误码检索，不检索参数和回执', () => {
  const retry: TraceEvent = {
    ...tool,
    code: undefined,
    retries: 1,
    events: [
      {
        type: 'tool.retry',
        seq: 1,
        time: new Date(0).toISOString(),
        taskId: 'task',
        stepId: 'step',
        data: { code: 'RATE_LIMITED', params: 'hidden inputs', summary: 'hidden output' },
      },
    ],
  }
  const search = (term: string) => [...filterEvents([retry], [], null, '工具', true, term)]
  expect(search('rate_limited')).toEqual(['one'])
  expect(search('hidden')).toEqual([])
})

test('轮次标题只保留首行摘要，不在标题和提示中回显密钥', () => {
  expect(turnTitle('查看合并周报\n附件内容')).toBe('查看合并周报')
  expect(turnTitle('检查连接\nAuthorization: Bearer private-fixture')).toBe('已隐藏敏感内容')
  expect(turnTitle('📌'.repeat(82))).toBe('📌'.repeat(80) + '…')
})

test('调用链路与对话双向定位，支持拖选、组合筛选、键盘导航和窄屏返回', async ({ page }) => {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  if (!address || typeof address === 'string') throw Error('NO_PORT')
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  const dir = await mkdtemp(join(tmpdir(), 'aria-trace-'))
  const server = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: { PATH: process.env.PATH, ARIA_DATA_DIR: dir, ARIA_PORT: String(address.port), ARIA_MODEL_MODE: 'demo' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    for await (const line of createInterface({ input: server.stdout })) if (line.startsWith('ARIA_READY')) break
    await page.goto('http://localhost:' + address.port)
    const message = page.getByRole('textbox', { name: '发送消息' })
    await message.fill('伦敦现在几点？')
    await message.press('Enter')
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const button = (name: string) => panel.getByRole('button', { name, exact: true })
    const search = panel.getByRole('searchbox', { name: '搜索调用链路' })
    const timeline = panel.getByRole('toolbar', { name: /调用时间线/ })
    const bars = timeline.getByRole('button')
    const rows = panel.locator('.trace-row')
    await expect(button('clock.now 调用明细')).toBeVisible()
    await button('按耗时').click()
    await expect(panel).toContainText('保留轮次间空闲')
    await button('按顺序').click()
    await bars.first().focus()
    await page.keyboard.press('ArrowRight')
    await expect(bars.nth(1)).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await button('关闭详情').click()
    await expect(rows.nth(1)).toBeFocused()
    const area = await timeline.boundingBox()
    if (!area) throw Error('NO_TIMELINE')
    await page.mouse.move(area.x + 2, area.y + 10)
    await page.mouse.down()
    await page.mouse.move(area.x + area.width / 2, area.y + 10, { steps: 6 })
    await page.mouse.up()
    await expect(button('清除选区')).toBeVisible()
    expect(await rows.count()).toBeLessThan(await bars.count())
    await button('清除选区').click()
    await button('工具').click()
    await search.fill('clock.now')
    await expect(rows).toHaveCount(1)
    await button('仅异常').click()
    await expect(panel).toContainText('没有匹配的记录')
    await timeline
      .getByRole('button', { name: /clock.now/ })
      .first()
      .click()
    await expect(panel.getByRole('region', { name: 'clock.now 调用明细' })).toContainText('Europe/London')
    await button('恢复筛选').click()
    await expect(rows).toHaveCount(0)
    await button('清除筛选').click()
    await page.setViewportSize({ width: 560, height: 820 })
    const stats = panel.locator('.trace-stats')
    await expect(stats).toBeInViewport({ ratio: 1 })
    expect(
      await stats.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)),
    ).toBeLessThanOrEqual(2)
    await page.setViewportSize({ width: 375, height: 667 })
    const tool = button('clock.now 调用明细')
    await tool.click()
    await button('返回列表').click()
    await expect(tool).toBeFocused()
    await tool.press('Enter')
    await button('定位到第 1 轮对话').click()
    await expect(page.locator('article .tool-row > summary')).toBeFocused()

    // A legacy snapshot can have audit-only denials without any tool event.
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: '新对话' }).click()
    await message.fill('为什么天空是蓝色的？')
    await message.press('Enter')
    await expect(page.getByText(/瑞利散射/)).toBeVisible()
    await page.route('**/api/conversations/*/audit', (route) =>
      route.fulfill({
        json: [
          {
            event: 'tool.denied',
            code: 'PERMISSION_DENIED',
            callId: 'denied-only',
            toolId: 'files.list',
            time: new Date().toISOString(),
            attempt: 0,
            version: '1',
            policyRevision: 1,
            taskId: 'earlier',
          },
        ],
      }),
    )
    await page.getByRole('tab', { name: '调用链路' }).click()
    await button('仅异常').click()
    await expect(panel).toContainText('未派发')
    await expect(panel).toContainText('0 次工具调用')
    await expect(rows).toHaveCount(1)
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit')
      server.kill('SIGTERM')
      await stopped
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('交接链路在窄屏上可定位待核对状态，详情只读且不显示摘要原文', async ({ page }) => {
  const id = '820a12a2-ba79-4716-8020-272f86399fb3'
  const status = {
    handoffId: 'h1',
    status: 'departed',
    strategy: 'summary',
    from: { engine: 'codex', conversationId: 'prior' },
    to: { engine: 'direct', conversationId: id },
    contextChars: 13,
    truncated: true,
    createdAt: 100,
    updatedAt: 200,
    audit: [{ revision: 1, at: 100, engine: 'direct', event: 'ready' }],
    text: 'PRIVATE_HANDOFF',
  }
  const target = 'eb6672f6-9ba9-45ea-9b0b-9def35338c69'
  const next = {
    ...status,
    handoffId: 'h2',
    from: status.to,
    to: { engine: 'codex', conversationId: target },
    delivery: 'unknown',
  }
  const agent = {
    id: target,
    title: '交接目标',
    path: '',
    status: 'idle',
    model: 'mock',
    updated: 200,
    waiting: false,
    revision: 1,
    entries: [],
    approvals: [],
    handoffs: [next],
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'handoff/status?id=h1') return { ...status, from: undefined, updatedAt: 201 }
    if (url === 'handoff/status?id=h2') return next
    if (url === 'agent/poll') return agent
    if (url === 'agent/list') return { available: false, items: [agent] }
    if (url === 'conversations/' + id)
      return {
        messages: [],
        events: [],
        lastEventSeq: 0,
        task: null,
        handoffs: [status, next],
      }
    if (url === 'conversations/' + id + '/requests' || url === 'conversations/' + id + '/audit') return []
  })
  try {
    await page.setViewportSize({ width: 375, height: 667 })
    await page.goto('http://localhost/?chat=' + id)
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    await panel.getByRole('button', { name: '交接', exact: true }).click()
    const rows = panel.locator('.trace-row')
    await expect(rows).toHaveCount(2)
    await expect(panel).toContainText('0 轮 · 0 次工具调用')
    await rows.filter({ hasText: '来自 Codex' }).click()
    const detail = panel.getByRole('region', { name: '事件详情' })
    await expect(detail).toContainText('摘要 13 字 · 已截断')
    await expect(detail.getByRole('list', { name: '交接审计' })).toContainText('接收方就绪，等待首发')
    await expect(detail).not.toContainText('PRIVATE_HANDOFF')
    await expect(detail.getByRole('button', { name: /取消交接|重试|确认交接/ })).toHaveCount(0)
    const link = detail.getByRole('button', { name: '查看原对话' })
    await link.click()
    await expect(link).toHaveCount(0)
    await expect(detail).not.toContainText('来自 Codex')
    await expect(detail).toContainText('关联对话不可用')
    await expect(page).toHaveURL('http://localhost/?chat=' + id)
    expect(host.calls.some((call) => call.url === 'handoff/status?id=h1')).toBe(true)
    await detail.getByRole('button', { name: '返回列表' }).click()
    await panel.getByRole('button', { name: '仅异常' }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('待核对')
    await rows.click()
    await detail.getByRole('button', { name: '打开新对话' }).click()
    await expect(page).toHaveURL('http://localhost/?agent=' + target)
    await page.getByRole('tab', { name: '调用链路' }).click()
    await rows.filter({ hasText: '来自 Aria 直连' }).click()
    await detail.getByRole('button', { name: '查看原对话' }).click()
    await expect(page).toHaveURL('http://localhost/?chat=' + id)
    expect(host.calls.filter((call) => call.url === 'handoff/status?id=h2')).toHaveLength(2)
    expect(host.calls.some((call) => call.url === 'agent/send' || call.url === 'agent/create')).toBe(false)
    expect(host.calls.filter((call) => call.method === 'POST' && /^(personal|handoff)\//.test(call.url))).toEqual([])
  } finally {
    await host.close()
  }
})

test('Codex 等待与网络重试区分显示，直达重试计时，恢复后冻结时长', async ({ page }) => {
  const id = crypto.randomUUID()
  const start = Date.now() - 65000
  const turnId = 'turn'
  const input = { id: 'user', kind: 'user', text: '你好', title: '', turnId }
  const retry = {
    id: 'connection',
    kind: 'notice',
    text: '',
    title: '网络重试',
    turnId,
    startedAtMs: start,
    networkRetries: 3,
    status: 'retrying',
  }
  let revision = 1
  const snapshot = () => ({
    id,
    title: '网络等待',
    path: '',
    status: revision === 3 ? 'completed' : 'running',
    model: 'mock',
    updated: start,
    waiting: false,
    revision,
    approvals: [],
    runId: 'user',
    ...(revision < 3 && { modelWait: { since: start, ...(revision === 2 && { stopAt: start + 120000 }) } }),
    entries: [
      input,
      ...(revision === 1
        ? []
        : revision === 2
          ? [retry]
          : [
              { ...retry, status: 'completed', durationMs: 67000 },
              {
                id: 'build',
                kind: 'command',
                title: 'build',
                text: 'ok',
                turnId,
                status: 'completed',
                startedAtMs: start + 66500,
                durationMs: 1000,
              },
              { id: 'answer', kind: 'answer', title: 'Codex', text: '已收到', turnId, status: 'completed' },
            ]),
    ],
  })
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [snapshot()] }
    if (url === 'agent/poll') return snapshot()
    if (url === 'agent/models') return { provider: 'mock', models: [] }
  })
  try {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('http://localhost/?agent=' + id)
    const status = page.locator('.agent-state')
    await expect(status).toContainText('暂未收到模型响应')
    await expect(status).not.toContainText('重试')
    revision = 2
    await expect(status).toContainText('正在重试 · 第 3 次')
    await status.getByText('检查连接').click()
    await expect(status).toContainText('秒后请求停止')
    await expect(status).toContainText('Codex 报告连接中断')
    expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await expect(page.getByRole('button', { name: '停止', exact: true })).toBeEnabled()
    await status.getByRole('button', { name: '查看重试记录' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const detail = panel.getByLabel('网络重试耗时')
    await expect(detail).toContainText('网络重试 3 次')
    await expect(panel.locator('.trace-stats')).toContainText('0 次工具调用')
    await panel.getByRole('button', { name: '计时', exact: true }).click()
    await expect(panel.locator('.trace-inspector')).toContainText('重试中')
    revision = 3
    await expect(detail).toContainText('等待 67.00 s')
    await expect(panel.locator('.trace-stats')).toContainText('耗时 67.50 s')
    await expect(panel.locator('.trace-stats')).toContainText('1 次工具调用')
    await expect(panel.locator('.trace-inspector')).not.toContainText('重试中')
    await page.keyboard.press('Escape')
    await expect(page.locator('article')).toContainText('已收到')
    await expect(status).toHaveCount(0)
    expect(host.calls.some((c) => ['agent/stop', 'agent/send', 'agent/steer'].includes(c.url))).toBe(false)
  } finally {
    await host.close()
  }
})

test('本轮各阶段按墙钟时间拆分，重叠只计一次，其他轮次不混入', () => {
  const task: TraceEvent = {
    ...tool,
    kind: 'task',
    isTool: false,
    start: 0,
    duration: 10000,
    turnTiming: { submitted: 0, started: 500, output: [{ first: 8000, last: 9500 }], ended: 10000 },
  }
  const rows: TraceEvent[] = [
    { ...tool, start: 2000, duration: 4000 },
    { ...tool, start: 5000, duration: 1000 },
    { ...tool, start: 2500, duration: 1000, kind: 'permission', isTool: false },
    { ...tool, start: 5500, duration: 1500, kind: 'network', isTool: false },
    { ...tool, start: 0, duration: 10000, turn: '2' },
  ]
  const split = splitTurnTime(task, rows)!
  expect(Object.fromEntries(split.totals)).toEqual({
    任务启动: 500,
    首字等待: 2500,
    工具执行: 2500,
    审批等待: 1000,
    网络重试: 1500,
    回复输出: 1500,
    未分段: 500,
  })
  expect(split.parts.reduce((n, p) => n + p.ms, 0)).toBe(10000)
  const once = splitTurnTime(
    { ...task, turnTiming: { submitted: 0, started: 500, ended: 10000, output: [{ first: 8000, last: 8000 }] } },
    rows,
  )!
  expect(once.parts.reduce((n, p) => n + p.ms, 0)).toBe(10000)
  expect(once.totals.has('回复输出')).toBe(false)
  expect(splitTurnTime(tool, rows)).toBeUndefined()
  expect(
    splitTurnTime({ ...task, turnTiming: { submitted: 0, output: [], outcome: 'interrupted' } }, [])?.totals.get(
      '未分段',
    ),
  ).toBe(10000)
})

test('Codex 从对话直达本轮计时，最后进展与耗时随完成冻结', async ({ page }) => {
  const id = crypto.randomUUID()
  const submitted = Date.now() - 12000
  let done = false
  const view = () => ({
    id,
    title: '耗时测试',
    path: '',
    model: 'mock',
    status: done ? 'completed' : 'running',
    revision: done ? 2 : 1,
    updated: submitted,
    waiting: false,
    approvals: [],
    runId: 'user',
    entries: [
      {
        id: 'user',
        kind: 'user',
        text: '检查',
        title: '',
        turnId: 't',
        timing: {
          submitted,
          started: submitted + 500,
          lastProgress: submitted + 9000,
          output: [{ first: submitted + 7000, last: submitted + (done ? 7000 : 9000) }],
          ...(done && { ended: submitted + 10000, outcome: 'completed' }),
        },
      },
      {
        id: 'retry',
        kind: 'notice',
        title: '网络重试',
        text: '',
        turnId: 't',
        networkRetries: 2,
        startedAtMs: submitted + 1000,
        durationMs: 3000,
        status: 'completed',
      },
      { id: 'answer', kind: 'answer', title: 'Codex', text: '完成', turnId: 't', status: 'completed' },
    ],
  })
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [view()] }
    if (url === 'agent/poll') return view()
    if (url === 'agent/models') return { provider: 'mock', models: [] }
  })
  try {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('http://localhost/?agent=' + id)
    await expect(page.locator('.agent-state')).toContainText('最后进展')
    await page.getByRole('button', { name: /本轮耗时/ }).click()
    const detail = page.getByLabel('本轮耗时拆分')
    await expect(detail).toContainText('任务启动500 ms')
    await expect(detail).toContainText('首字等待3.50 s')
    await expect(detail).toContainText('网络重试3.00 s')
    await expect(detail).toContainText('回复输出2.00 s')
    done = true
    await expect(detail).toContainText('未观测到分段输出')
    await expect(detail).toContainText('耗时拆分10.00 s')
    await expect(page.locator('.trace-stats')).toContainText('耗时 10.00 s')
    expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(page.locator('.agent-state')).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('审批摘要统一截断和过滤', () => {
  expect(approvalTitle('助手' + String.fromCharCode(10) + '次行', '测'.repeat(81))).toBe(
    '助手 · ' + '测'.repeat(80) + '…',
  )
  expect(approvalTitle(undefined, 'password=example')).toBe('已隐藏敏感内容')
})
test('目录草稿版本决定任务提示', () => {
  const snapshot = {
    task: { taskId: 't', status: 'waiting_input' },
    fileScope: { state: 'selected', directories: ['a'], version: 1 },
    messages: [{ seq: 2 }],
    events: [
      {
        type: 'task.waiting_input',
        taskId: 't',
        data: { reason: 'PROJECT_MODE', fileVersion: 1, modePromptSeq: 2, upgrade: 'modify' },
      },
    ],
  } as unknown as NonNullable<Parameters<typeof taskPrompt>[0]>
  expect(taskPrompt(snapshot, 'auto', true, snapshot.fileScope)?.upgrade).toBe('modify')
  expect(taskPrompt(snapshot, 'auto', true, { ...snapshot.fileScope!, version: 2 })).toBeUndefined()
})
for (const mode of ['running', 'failed', 'uncertain', 'history'])
  test('Codex 本轮恢复 ' + mode, async ({ page }) => {
    const id = crypto.randomUUID(),
      now = Date.now()
    const user = { kind: 'user', text: '检查', title: '', id: 'user', turnId: 't' }
    const retry = {
      kind: 'notice',
      title: '网络重试',
      text: '',
      networkRetries: 2,
      status: 'failed',
      id: 'retry',
      turnId: 't',
      startedAtMs: now - 3000,
      durationMs: 3000,
    }
    const view = {
      id,
      title: '恢复',
      path: '',
      model: 'mock',
      revision: 1,
      updated: now,
      waiting: false,
      approvals: [],
      runId: 'user',
      status: mode === 'running' ? 'running' : 'failed',
      modelWait: { since: now },
      canEditRetry: true,
      failureUncertain: mode === 'uncertain',
      entries: [
        { ...user, id: 'old', turnId: 'o' },
        { ...retry, id: 'oldRetry', turnId: 'o', networkRetries: 9, status: 'retrying' },
        user,
        ...(mode === 'failed' || mode === 'uncertain' ? [retry] : []),
      ],
    }
    const host = await localHost(page, ({ url }) => {
      if (url === 'agent/list') return { available: true, items: [view] }
      if (url === 'agent/poll') return view
      if (url === 'agent/models') return { provider: 'mock', models: [] }
    })
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.goto('http://localhost/?agent=' + id)
      if (mode === 'running') {
        await expect(page.locator('.agent-state')).toContainText('等待模型响应')
        return
      }
      const group = page.getByRole('group', { name: '本轮恢复' })
      await expect(group).toBeVisible()
      expect(await group.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
      if (mode === 'history') {
        await expect(group.getByText(/查看重试记录/)).toHaveCount(0)
        return
      }
      if (mode === 'uncertain') {
        await expect(group).toContainText('执行结果未确认')
        await expect(group.getByRole('button', { name: /编辑并重试|切换模型/ })).toHaveCount(0)
      } else {
        await expect(group.getByRole('status')).toContainText('网络重试：连接失败')
        await group.getByRole('button', { name: '切换模型', exact: true }).click()
        await expect(page.getByRole('dialog', { name: '选择会话模型' })).toBeVisible()
        await page.keyboard.press('Escape')
        await group.getByText('编辑并重试').click()
        await page.locator('.user textarea').press('Escape')
      }
      await group.getByText('查看重试记录 · 2 次').click()
      await expect(page.getByLabel('网络重试耗时')).toContainText('网络重试 2 次')
      expect(host.calls.filter((c) => c.url === 'agent/send')).toEqual([])
    } finally {
      await host.close()
    }
  })
