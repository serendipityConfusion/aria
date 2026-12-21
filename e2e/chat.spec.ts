import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'

test('端口已占用时说明如何停止旧服务，且不初始化数据目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-busy-port-'))
  const socket = createServer()
  try {
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const address = socket.address()
    if (!address || typeof address === 'string') throw Error('NO_PORT')
    const port = String(address.port)
    const proc = spawn(process.execPath, ['apps/server/dist/main.js'], {
      env: { PATH: process.env.PATH, ARIA_PORT: port, ARIA_DATA_DIR: dir, ARIA_MODEL_MODE: 'demo' },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 15000,
    })
    let error = ''
    proc.stderr.setEncoding('utf8').on('data', (chunk) => (error += chunk))
    const [code] = await once(proc, 'close')
    expect(code).toBe(1)
    expect(error).toContain('EADDRINUSE')
    expect(error).toContain('端口 ' + port + ' 已被占用')
    expect(error).toContain('Ctrl+C')
    expect(await readdir(dir)).toEqual([])
  } finally {
    socket.close()
    await rm(dir, { recursive: true, force: true })
  }
})

for (const passkey of [false, true]) {
  test(
    (passkey ? '通行密钥' : '默认免登录') + ' → 邮件润色追问 → 刷新续接 → 重启回放 → 通用问答',
    async ({ page, context }) => {
      const dir = await mkdtemp(join(tmpdir(), 'aria-e2e-'))
      const socket = createServer()
      socket.listen(0, '127.0.0.1')
      await once(socket, 'listening')
      const address = socket.address()
      if (!address || typeof address === 'string') throw Error('NO_PORT')
      const port = String(address.port)
      await new Promise<void>((r) => socket.close(() => r()))
      const origin = 'http://localhost:' + port
      const boot = (usePasskey = passkey, overrides: Record<string, string> = {}) =>
        spawn(process.execPath, ['apps/server/dist/main.js'], {
          env: {
            ...(usePasskey ? { ARIA_AUTH_MODE: 'passkey' } : {}),
            PATH: process.env.PATH,
            ARIA_MODEL_MODE: 'demo',
            ARIA_PLUGINS: 'writing,clock,weather',
            ARIA_COMPACT_KEEP_RECENT_TURNS: '1',
            ARIA_PORT: port,
            ARIA_DATA_DIR: dir,
            ...overrides,
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        })
      let proc = boot()
      async function ready() {
        let code = ''
        for await (const line of createInterface({ input: proc.stdout })) {
          if (line.startsWith('ARIA_SETUP ')) code = line.slice(11)
          if (line.startsWith('ARIA_READY ')) return code
        }
        throw Error('server failed before becoming ready')
      }
      async function stop() {
        if (proc.exitCode === null && proc.signalCode === null) {
          const done = once(proc, 'exit')
          proc.kill('SIGTERM')
          await done
        }
      }
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      try {
        const code = await ready()
        const api = context.request
        if (passkey) {
          expect(code).toBeTruthy()
          const cdp = await context.newCDPSession(page)
          await cdp.send('WebAuthn.enable')
          await cdp.send('WebAuthn.addVirtualAuthenticator', {
            options: {
              protocol: 'ctap2',
              transport: 'internal',
              hasResidentKey: true,
              hasUserVerification: true,
              isUserVerified: true,
              automaticPresenceSimulation: true,
            },
          })
          expect((await api.get(origin + '/api/conversations')).status()).toBe(401)
          await page.goto(origin)
          await page.getByLabel('初始绑定码').fill(code)
          await page.getByRole('button', { name: '创建通行密钥' }).click()
        } else {
          expect(code).toBe('')
          await page.goto(origin)
        }
        const box = page.getByRole('textbox', { name: '发送消息' })
        await expect(box).toBeVisible()
        if (!passkey) {
          await expect(page.getByLabel('初始绑定码')).toHaveCount(0)
          await expect(page.getByRole('button', { name: '退出登录' })).toHaveCount(0)
        }
        const send = async (text: string) => {
          await box.fill(text)
          await box.press('Enter')
        }
        await send('帮我润色邮件')
        await expect(page.getByText(/请把邮件原文发给我/)).toBeVisible()
        const first = page.url()
        const id = new URL(first).searchParams.get('chat')
        expect(id).toBeTruthy()
        const url = origin + '/api/conversations/' + id
        const before = await (await api.get(url)).json()
        expect(before.task.status).toBe('waiting_input')
        await page.reload()
        await expect(page.getByText(/请把邮件原文发给我/)).toBeVisible()
        await send('明天把报表发给我。')
        await expect(page.getByText(/烦请您明天把报表/)).toBeVisible()
        const after = await (await api.get(url)).json()
        expect(after.task.taskId).toBe(before.task.taskId)
        expect(after.task.status).toBe('completed')
        expect(after.messages).toHaveLength(4)
        const cursor = after.lastEventSeq
        const replay = await page.evaluate(
          async ({ url, start, end }) => {
            const stream = await fetch(url + '/events?after=0', { headers: { 'Last-Event-ID': String(start) } })
            const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
            let history = ''
            while (!history.includes('id: ' + end + '\n')) {
              const { value, done } = await reader.read()
              if (done) break
              history += value
            }
            await reader.cancel()
            return [...history.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))
          },
          { url, start: before.lastEventSeq, end: cursor },
        )
        expect(replay).toEqual(
          after.events.filter((e: { seq: number }) => e.seq > before.lastEventSeq).map((e: { seq: number }) => e.seq),
        )
        if (passkey) {
          await page.getByRole('button', { name: '退出登录' }).click()
          await expect(page.getByRole('button', { name: '使用通行密钥登录' })).toBeVisible()
          expect((await api.get(url)).status()).toBe(401)
        }
        if (passkey) await page.goto('about:blank')
        await stop()
        if (passkey) {
          // 使用已绑定的数据库临时关闭验证，再恢复后应仍可用原通行密钥登录。
          proc = boot(false)
          expect(await ready()).toBe('')
          await page.goto(first)
          await expect(page.getByText(/烦请您明天把报表/)).toBeVisible()
          await expect(page.getByRole('button', { name: '退出登录' })).toHaveCount(0)
          await page.goto('about:blank')
          await stop()
        }
        proc = boot()
        expect(await ready()).toBe('')
        if (passkey) expect((await api.get(url)).status()).toBe(401)
        if (passkey) {
          await page.goto(first)
          await page.getByRole('button', { name: '使用通行密钥登录' }).click()
        }
        await expect(page.getByText(/烦请您明天把报表/)).toBeVisible()
        expect((await (await api.get(url)).json()).lastEventSeq).toBe(cursor)
        await page.setViewportSize({ width: 390, height: 844 })
        await send('为什么天空是蓝色的？')
        await expect(page.getByText(/瑞利散射/)).toBeVisible()
        await expect(page.locator('article')).not.toContainText('未匹配技能')
        const traceTab = page.getByRole('tab', { name: '调用链路' })
        const trace = page.getByRole('tabpanel', { name: '调用链路' })
        await expect(page.locator('.tool-group')).toHaveCount(0)
        await traceTab.click()
        await trace.getByRole('button', { name: '步骤', exact: true }).click()
        await expect(page.getByText('未匹配技能', { exact: false }).first()).toBeVisible()
        await page.keyboard.press('Escape')
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        const result = await (await api.get(url)).json()
        expect(result.messages).toHaveLength(6)
        expect(result.task.mode).toBe('general')
        expect(result.task.taskId).not.toBe(before.task.taskId)
        await send('伦敦现在几点')
        await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
        await expect(page.locator('article .tool-details, article .progress')).toHaveCount(0)
        await traceTab.click()
        await trace.getByRole('button', { name: '步骤', exact: true }).click()
        await trace.locator('.trace-row').filter({ hasText: '世界时钟 · 读取成功' }).click()
        await expect(page.getByText(/clock.now · 服务端 · 第 1 次/)).toBeVisible()
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: '展开侧栏' }).click()
        await page.getByRole('button', { name: '本机管理' }).click()
        const dialog = page.getByRole('dialog')
        const space = page.getByRole('main', { name: '提供方管理' })
        await expect(space.getByRole('button', { name: '本机模型' })).toBeVisible()
        await expect(space.getByRole('button', { name: /调用明细/ })).toHaveCount(0)
        await space.getByRole('button', { name: '返回对话' }).click()
        await page.getByRole('button', { name: '展开侧栏' }).click()
        await page.getByRole('button', { name: '插件管理' }).click()
        await expect(
          page
            .getByRole('region', { name: '插件管理' })
            .getByText(/未绑定/)
            .first(),
        ).toBeVisible()
        await page.keyboard.press('Escape')
        await traceTab.click()
        await expect(trace).toContainText('帮我润色邮件')
        const backToList = trace.getByRole('button', { name: '返回列表' })
        await backToList.click()
        await trace.getByRole('button', { name: '工具', exact: true }).click()
        await expect(trace.getByText('读取成功', { exact: true }).filter({ visible: true })).toBeVisible()
        const auditDetails = trace.getByRole('button', { name: /调用明细/ })
        await expect(auditDetails).toHaveCount(1)
        await auditDetails.click()
        await expect(trace.getByRole('region', { name: 'clock.now 调用明细' })).toContainText('Europe/London')
        expect(await trace.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: '压缩上下文' }).click()
        await expect(page.getByText(/已压缩历史对话/)).toBeVisible()
        await traceTab.click()
        await backToList.click()
        await trace.getByRole('button', { name: '模型', exact: true }).click()
        await expect(trace).toContainText('压缩模型')
        await trace.getByRole('button', { name: '压缩', exact: true }).click()
        await expect(trace).toContainText('已压缩上下文')
        await page.reload()
        await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
        const details = page.getByRole('button', { name: /调用明细/ })
        await expect(details).toHaveCount(0)
        await traceTab.click()
        await trace.getByRole('button', { name: '工具', exact: true }).click()
        await expect(details).toBeVisible()
        await details.click()
        const panel = page.getByRole('region', { name: 'clock.now 调用明细' })
        await expect(panel).toContainText('"city": "伦敦"')
        await expect(panel).toContainText('"zone": "Europe/London"')
        await expect(panel).toContainText('第 1 次')
        await expect(panel).toContainText('调用编号')
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        await trace.getByRole('button', { name: '返回列表' }).click()
        await expect(panel).toHaveCount(0)
        await expect(details).toBeFocused()
        await page.keyboard.press('Escape')
        expect((await (await api.get(url + '/audit')).json()).map((a: { event: string }) => a.event)).toEqual([
          'tool.allowed',
          'tool.dispatched',
          'tool.succeeded',
        ])
        await send('伦敦天气')
        await expect(page.getByText(/工具未绑定/)).toBeVisible()
        await expect(page.locator('article')).not.toContainText('weather.query')
        await traceTab.click()
        await trace.getByRole('button', { name: '工具', exact: true }).click()
        await expect(trace.locator('.trace-row').filter({ hasText: 'weather.query' })).toContainText('未派发')
        await page.keyboard.press('Escape')
        await expect(page.getByRole('button', { name: '重试当前步骤' })).toBeVisible()
        await page.getByRole('button', { name: '结束任务' }).click()
        await expect(page.getByRole('button', { name: '重试当前步骤' })).toHaveCount(0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        if (!passkey) {
          const count = (await (await api.get(url)).json()).messages.length
          await stop()
          proc = boot(false, { ARIA_PLUGINS: 'weather', ARIA_TOOL_BINDINGS: 'weather.query' })
          await ready()
          await send('这条消息不能由旧页面自动重发')
          await expect(page.getByRole('alert')).toContainText('请刷新页面')
          expect((await (await api.get(url)).json()).messages).toHaveLength(count)
          await page.reload()
          await box.fill('/')
          await expect(page.getByRole('button', { name: /指定实时天气/ })).toBeVisible()
          await expect(page.getByRole('button', { name: /指定邮件润色|指定世界时钟/ })).toHaveCount(0)
          await expect(page.getByText(/天气查询会向 Open-Meteo 发送城市坐标/)).toBeVisible()
        }
        await page.getByRole('button', { name: '展开侧栏' }).click()
        const menu = page.getByRole('button', { name: '对话操作 帮我润色邮件' })
        const remove = dialog.getByRole('button', { name: '删除对话' })
        await page.getByRole('button', { name: '帮我润色邮件', exact: true }).focus()
        await page.keyboard.press('Tab')
        await expect(menu).toBeFocused()
        await expect(menu).toHaveCSS('opacity', '1')
        await menu.press('Enter')
        await remove.click()
        await expect(dialog).toContainText('帮我润色邮件')
        await dialog.getByRole('button', { name: '取消' }).click()
        await expect(menu).toBeVisible()
        expect((await api.get(url)).status()).toBe(200)
        await page.getByRole('button', { name: '新对话' }).click()
        await send('为什么天空是蓝色的？')
        await expect(page.getByText(/瑞利散射/)).toBeVisible()
        const current = page.url()
        await page.setViewportSize({ width: 1200, height: 850 })
        await page.getByRole('button', { name: '展开侧栏' }).click()
        const secondTab = await context.newPage()
        await secondTab.goto(first)
        await expect(secondTab.getByText(/伦敦当地时间为/)).toBeVisible()
        await secondTab.getByRole('tab', { name: '调用链路' }).click()
        await expect(secondTab.getByRole('tabpanel', { name: '调用链路' })).toContainText('weather.query')
        await expect(secondTab.getByRole('tabpanel', { name: '调用链路' })).toContainText('未派发')
        await page.getByRole('button', { name: '帮我润色邮件', exact: true }).hover()
        await expect(menu).toHaveCSS('opacity', '1')
        await menu.click()
        await dialog.getByRole('button', { name: '归档对话' }).click()
        await expect(menu).toHaveCount(0)
        await expect(page).toHaveURL(current)
        await page.getByRole('button', { name: /已归档/ }).click()
        await page.getByRole('button', { name: '帮我润色邮件', exact: true }).hover()
        await menu.click()
        await dialog.getByRole('button', { name: '重命名' }).click()
        const name = dialog.getByRole('textbox', { name: '对话名称' })
        await name.fill('   ')
        await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled()
        await name.fill('  邮件存档  ')
        await name.press('Enter')
        await expect(secondTab.locator('.room header .title')).toHaveText('邮件存档')
        await page.reload()
        await expect(page.getByRole('button', { name: '邮件存档', exact: true })).toHaveCount(0)
        await page.getByRole('button', { name: /已归档/ }).click()
        const archived = page.getByRole('button', { name: '邮件存档', exact: true })
        const renamedMenu = page.getByRole('button', { name: '对话操作 邮件存档' })
        await box.fill('尚未发送的草稿')
        await archived.click({ button: 'right', position: { x: 32, y: 16 } })
        await expect(dialog).toBeInViewport({ ratio: 1 })
        const rowRect = await archived.boundingBox()
        const menuRect = await dialog.boundingBox()
        expect(Math.abs(menuRect!.x - rowRect!.x - 32)).toBeLessThan(2)
        await remove.click()
        await expect(dialog).toContainText('邮件存档')
        await page.keyboard.press('Escape')
        await expect(archived).toBeVisible()
        await expect(page).toHaveURL(current)
        await expect(box).toHaveValue('尚未发送的草稿')
        await archived.hover()
        await renamedMenu.click()
        await dialog.getByRole('button', { name: '取消归档' }).click()
        await expect(archived).toHaveCount(0)
        await page.getByRole('button', { name: '最近对话' }).click()
        await archived.click({ button: 'right' })
        await remove.click()
        await dialog.getByRole('button', { name: '确认删除' }).click()
        await expect(archived).toHaveCount(0)
        await expect(box).toHaveValue('尚未发送的草稿')
        await expect(page).toHaveURL(current)
        await expect(page.getByText(/瑞利散射/)).toBeVisible()
        await expect(secondTab).toHaveURL(origin + '/', { timeout: 10000 })
        await expect(secondTab.getByRole('tabpanel', { name: '调用链路' })).toHaveCount(0)
        await expect(secondTab.getByText(/伦敦当地时间为/)).toHaveCount(0)
        await secondTab.close()
        expect((await api.get(url)).status()).toBe(404)
        await page.getByRole('button', { name: /^为什么天空/ }).hover()
        await page.getByRole('button', { name: /对话操作 为什么天空/ }).click()
        await remove.click()
        await dialog.getByRole('button', { name: '确认删除' }).click()
        await expect(page).toHaveURL(origin + '/')
        await expect(page.getByText('今天想聊点什么？')).toBeVisible()
        await page.reload()
        await expect(page.getByText('对话会保存在这里')).toBeVisible()
        expect(errors).toEqual([])
      } finally {
        await stop()
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
}

test('桌面主窗口可直接对话，与独立网页共享历史，支持快捷键、助手和本机管理', async ({ page, browser }) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-desktop-chat-'))
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  if (!address || typeof address === 'string') throw Error('NO_PORT')
  const port = String(address.port)
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  const origin = 'http://localhost:' + port
  const proc = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: {
      PATH: process.env.PATH,
      ARIA_PORT: port,
      ARIA_DATA_DIR: dir,
      ARIA_MODEL_MODE: 'demo',
      ARIA_COMPACT_TRIGGER_RATIO: '0.001',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const web = await browser.newPage()
  try {
    for await (const line of createInterface({ input: proc.stdout })) if (line.startsWith('ARIA_READY')) break
    await page.addInitScript(() => Object.defineProperty(window, '__ARIA_DESKTOP__', { value: true }))
    await page.goto(origin)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const box = page.getByRole('textbox', { name: '发送消息' })
    await expect(box).toBeFocused()
    await expect(button('本机管理')).toBeVisible()
    await box.fill('伦敦现在几点？')
    await box.press('Enter')
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
    const nothing = page.locator('article').getByText('暂无可压缩的历史', { exact: true })
    await expect(nothing).toHaveCount(0)
    await button('压缩上下文').click()
    await expect(nothing).toHaveCount(1)
    await expect(page.locator('article')).not.toContainText('已执行 /compact')
    await expect(page.getByRole('button', { name: /调用明细/ })).toHaveCount(0)
    const traceTab = page.getByRole('tab', { name: '调用链路' })
    const chatTab = page.getByRole('tab', { name: '对话', exact: true })
    const group = page.locator('article .tool-group')
    await expect(group).toHaveCount(1)
    await expect(group).not.toHaveAttribute('open', '')
    await group.locator('summary').first().click()
    await group.locator('.tool-row > summary').click()
    await expect(group).toContainText('Europe/London')
    await expect(group.locator('.tool-inline')).toContainText('伦敦 · ')
    await box.fill('草稿仍在')
    await button('查看此调用的链路').click()
    await expect(traceTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('region', { name: 'clock.now 调用明细' })).toContainText('Europe/London')
    await page.getByRole('button', { name: /定位到第.*轮对话/ }).click()
    await expect(chatTab).toHaveAttribute('aria-selected', 'true')
    await expect(group.locator('.tool-row > summary')).toBeFocused()
    await expect(box).toHaveValue('草稿仍在')
    await box.clear()
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await button('复制回复').click()
    await expect(page.getByText('请选中回复后手动复制')).toBeVisible()
    await web.goto(origin)
    await expect(web.getByRole('button', { name: '本机管理' })).toBeVisible()
    await web.getByRole('button', { name: '伦敦现在几点？', exact: true }).click()
    await expect(web.getByText(/伦敦当地时间为/)).toBeVisible()
    await expect(web.locator('article').getByText('暂无可压缩的历史')).toHaveCount(1)
    const other = web.getByRole('textbox', { name: '发送消息' })
    const activity = page.getByRole('tabpanel', { name: '调用链路' })
    await traceTab.click()
    await expect(activity).toContainText('clock.now')
    await activity.getByRole('button', { name: '模型', exact: true }).click()
    await expect(activity).toContainText('意图模型')
    await expect(activity).not.toContainText('读取成功')
    await activity.getByRole('button', { name: '任务', exact: true }).click()
    await expect(activity.getByText('任务已完成', { exact: true })).toHaveCount(1)
    await other.fill('为什么天空是蓝色的？')
    await other.press('Enter')
    await expect(web.getByText(/瑞利散射/)).toBeVisible()
    await expect(activity.getByText('任务已完成', { exact: true })).toHaveCount(2)
    await page.bringToFront()
    await chatTab.click()
    await expect(page.locator('article')).toContainText('瑞利散射')
    await box.press('Meta+n')
    await expect(page.getByText('今天想聊点什么？')).toBeVisible()
    await traceTab.click()
    await expect(activity).toContainText('暂无执行记录')
    await expect(activity).not.toContainText('clock.now')
    await page.keyboard.press('Escape')
    await box.fill('为什么天空是蓝色的？')
    await box.press('Enter')
    await expect(page.getByText(/瑞利散射/)).toBeVisible()
    await traceTab.click()
    await expect(activity).toContainText('任务已完成')
    await expect(activity).not.toContainText('clock.now')
    await page.goBack()
    await expect(activity).toContainText('暂无执行记录')
    await page.goBack()
    await activity.getByRole('button', { name: '全部展开' }).click()
    await expect(activity).toContainText('读取成功')
    await expect(activity.getByRole('button', { name: 'clock.now 调用明细' })).toHaveCount(1)
    await page.goForward()
    await page.goForward()
    await expect(activity).toContainText('任务已完成')
    await expect(activity).not.toContainText('clock.now')
    await page.setViewportSize({ width: 1080, height: 760 })
    // 旧会话的审计响应晚到时，不能恢复旧调用，也不能覆盖当前会话。
    const auditUrl = '**/api/conversations/*/audit'
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      auditUrl,
      async (route) => {
        const response = await route.fetch()
        await gate
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    const pending = page.waitForRequest(auditUrl)
    await button('伦敦现在几点？').click({ timeout: 2500 })
    await pending
    await activity.getByRole('button', { name: '全部展开' }).click()
    await expect(activity).toContainText('clock.now')
    await button('为什么天空是蓝色的？').click()
    await expect(activity).toContainText('任务已完成')
    const late = page.waitForResponse(auditUrl)
    release()
    await late
    await expect(activity).not.toContainText('clock.now')
    await page.route(auditUrl, (route) => route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }), { times: 1 })
    await button('伦敦现在几点？').click()
    await expect(activity.getByRole('alert')).toContainText('审计记录加载失败')
    await activity.getByRole('button', { name: '重新加载' }).click()
    await activity.getByRole('button', { name: '工具', exact: true }).click()
    await activity.getByRole('button', { name: 'clock.now 调用明细' }).click()
    await expect(activity.getByText('审计记录 · 3 条')).toBeVisible()
    await expect(activity.getByRole('alert')).toHaveCount(0)
    await expect(activity).toContainText('读取成功')
    for (const selector of ['.room header', '.trace-list', '.trace-detail']) {
      expect(await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    await chatTab.click()
    await box.fill('未发送的草稿')
    await traceTab.click()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(activity.getByRole('button', { name: '返回列表' })).toBeVisible()
    await expect(activity.locator('.trace-list')).not.toBeVisible()
    await expect(button('展开侧栏')).toBeVisible()
    await page.setViewportSize({ width: 1080, height: 760 })
    await expect(activity.locator('.trace-list')).toBeVisible()
    await expect(activity).toContainText('clock.now')
    await page.keyboard.press('Escape')
    await expect(activity).toHaveCount(0)
    await expect(box).toHaveValue('未发送的草稿')
    await box.press('Meta+,')
    await expect(page.getByRole('heading', { name: '设备与权限' })).toBeVisible()
    await page.getByRole('link', { name: '设备与权限' }).click()
    await expect(button('打开本机管理')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(box).toBeFocused()
    await expect(box).toHaveValue('未发送的草稿')
    await traceTab.click()
    // Returning to a wide viewport preserves the narrow layout's collapsed sidebar.
    await button('展开侧栏').click()
    await button('新对话').click()
    await expect(box).toBeVisible()
    await expect(chatTab).toHaveAttribute('aria-selected', 'true')
    await page.getByLabel('切换助手').selectOption('life')
    await expect(page.getByLabel('切换助手')).toHaveValue('life')
    await expect(button('伦敦现在几点？')).toHaveCount(0)
    await expect(button('本机管理')).toBeVisible()
    await box.fill('先保留这条草稿')
    await page.route('**/__aria_desktop__/device', (route) => route.abort())
    const manage = page.waitForRequest(origin + '/__aria_desktop__/device')
    await button('本机管理').click({ noWaitAfter: true })
    await manage
  } finally {
    await web.close()
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit')
      proc.kill('SIGTERM')
      await exited
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('自定义步数上限，刷新后调整上限继续执行，保留草稿且不重复调用', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-step-limit-'))
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  if (!address || typeof address === 'string') throw Error('NO_PORT')
  const port = String(address.port)
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  const origin = 'http://localhost:' + port
  const proc = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: {
      PATH: process.env.PATH,
      ARIA_PORT: port,
      ARIA_DATA_DIR: dir,
      ARIA_MODEL_MODE: 'demo',
      ARIA_PLUGINS: 'clock',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    for await (const line of createInterface({ input: proc.stdout })) if (line.startsWith('ARIA_READY')) break
    await page.goto(origin)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const box = page.getByRole('textbox', { name: '发送消息' })
    const settings = page.getByRole('button', { name: /^步数上限/ })
    const dialog = page.getByRole('dialog', { name: '步数上限' })
    const input = dialog.getByLabel('自定义步数')
    const save = dialog.getByRole('button', { name: '保存' })
    await expect(settings).toHaveAccessibleName('步数上限，自动 8 步')
    await settings.click()
    await input.fill('129')
    await expect(save).toBeDisabled()
    await input.fill('1')
    await save.click()
    const ask = async () => {
      await box.fill('上海现在几点？')
      await box.press('Enter')
      await expect(button('继续执行')).toBeVisible()
    }
    await ask()
    await page.reload()
    await expect(settings).toHaveAccessibleName('步数上限，1 步')
    await expect(page.getByText(/已达到 1 步上限/)).toBeVisible()
    await page.getByRole('tab', { name: /调用链路/ }).click()
    await expect(page.getByText('已达步数上限', { exact: true }).first()).toBeVisible()
    await button('返回对话继续执行').click()
    await page.setViewportSize({ width: 375, height: 740 })
    await box.fill('保留的草稿')
    await settings.click()
    await dialog.getByRole('button', { name: '16', exact: true }).click()
    await save.click()
    await expect(page.getByText(/最多再执行 16 步/)).toBeVisible()
    await expect(page.locator('.controls')).toHaveCount(1)
    expect(await page.locator('.controls').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('继续执行').click()
    await expect(page.getByText(/上海当地时间为/)).toBeVisible()
    await expect(box).toHaveValue('保留的草稿')
    await expect(page.locator('article .user')).toHaveCount(1)
    await expect(page.locator('article .tool-row')).toHaveCount(1)
    await settings.click()
    await input.fill('1')
    await save.click()
    await ask()
    await button('结束任务').click()
    await expect(button('继续执行')).toHaveCount(0)
    await settings.click()
    await dialog.getByRole('button', { name: '自动', exact: true }).click()
    await save.click()
    await expect(settings).toHaveAccessibleName('步数上限，自动 8 步')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      const done = once(proc, 'exit')
      proc.kill('SIGTERM')
      await done
    }
    await rm(dir, { recursive: true, force: true })
  }
})
