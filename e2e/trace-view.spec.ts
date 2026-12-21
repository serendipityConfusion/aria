import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { turnTitle } from '../apps/web/src/trace/display.js'
import { expect, test } from '@playwright/test'
import { chart, elapsed, filterEvents, formatDuration } from '../apps/web/src/trace/timeline.js'
import type { TraceEvent } from '../apps/web/src/trace/types.js'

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
  expect(timed.spans).toHaveLength(3)
  expect(timed.width).toBe(3250)
  expect(timed.boundaries.get('2')).toBe(3000)
  const ordered = chart(events, false)
  expect(ordered.spans.map((span) => span.end - span.start)).toEqual([1, 1, 1, 1])
  expect(ordered.boundaries.get('2')).toBe(2)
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
