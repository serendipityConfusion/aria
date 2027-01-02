import { openSettings } from './settings.js'
import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const a = server.address()
  if (!a || typeof a === 'string') throw Error('port')
  return String(a.port)
}
async function run(work: (origin: string) => Promise<void>, config: Record<string, string> = {}) {
  const server = createServer()
  const port = await listen(server)
  await new Promise<void>((r) => server.close(() => r()))
  const dir = await mkdtemp(join(tmpdir(), 'aria-m5-'))
  const proc = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: { PATH: process.env.PATH, ARIA_PORT: port, ARIA_DATA_DIR: dir, ARIA_MODEL_MODE: 'demo', ...config },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    for await (const line of createInterface({ input: proc.stdout }))
      if (line.startsWith('ARIA_READY')) return await work('http://localhost:' + port)
    throw Error('server did not start')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exit = once(proc, 'exit')
      proc.kill('SIGTERM')
      await exit
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('外观即时切换并跨标签页保留，精简首页不影响草稿和窄屏新建对话', async ({ page, context }) => {
  await run(async (origin) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const radio = (name: string) => page.getByRole('radio', { name })
    const simple = page.getByRole('switch', { name: '精简首页' })
    const root = page.locator('html')
    const input = page.getByLabel('发送消息')
    const other = await context.newPage()
    await page.goto(origin)
    await expect(button('世界时钟')).toHaveAccessibleDescription('伦敦现在几点？')
    await expect(root).toHaveCSS('background-color', 'rgb(247, 249, 253)')
    await other.goto(origin + '/?page=plugins')
    await expect(other.getByRole('heading', { level: 1, name: '插件' })).toBeVisible()
    await input.fill('尚未发送')
    await button('外观').click()
    await expect(radio('冰川蓝')).toBeChecked()
    const colors = new Set<string>()
    for (const name of ['冰川蓝', '松石青', '雾光紫', '深海夜色']) {
      await radio(name).check()
      colors.add(await root.evaluate((el) => getComputedStyle(el).getPropertyValue('--accent')))
    }
    expect(colors.size).toBe(4)
    await expect(other.locator('html')).toHaveCSS('color-scheme', 'dark')
    await simple.check()
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue('尚未发送')
    await expect(page.locator('.welcome img')).toBeHidden()
    await expect(page.locator('.prompts')).toBeHidden()
    await page.reload()
    await expect(input).toBeVisible()
    await expect(root).toHaveCSS('color-scheme', 'dark')
    await expect(page.locator('.prompts')).toBeHidden()
    await page.setViewportSize({ width: 320, height: 520 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await button('展开侧栏').click()
    await button('外观').click()
    await expect(page.getByRole('dialog', { name: '外观' })).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('dialog', { name: '外观' })).toHaveCSS('animation-name', 'none')
    await expect(simple).toBeChecked()
    await simple.uncheck()
    await radio('深海夜色').press('ArrowRight')
    await expect(radio('冰川蓝')).toBeChecked()
    const done = button('完成')
    await expect(done).toBeInViewport({ ratio: 1 })
    await expect(done).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await done.hover()
    await expect(done).toHaveCSS('text-decoration-line', 'none')
    await done.click()
    await expect(button('外观')).toBeFocused()
    await button('收起侧栏').click()
    await expect(page.locator('.prompts')).toBeVisible()
    await input.fill('伦敦现在几点？')
    await input.press('Enter')
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
    await expect(button('对话详情')).toBeInViewport({ ratio: 1 })
    await button('新对话').click()
    await expect(page).toHaveURL(origin + '/')
    await expect(input).toBeEmpty()
    await expect(other.locator('html')).toHaveCSS('color-scheme', 'light')
    await other.close()
  })
})

test('对话字号与左右留白可独立调整和恢复，跨标签页同步并在刷新后保留', async ({ page, context }) => {
  await run(async (origin) => {
    await page.goto(origin)
    await page.getByRole('button', { name: '世界时钟', exact: true }).click()
    const user = page.locator('.user p')
    const answer = page.locator('.answer .markdown p').first()
    const input = page.locator('.composer textarea')
    const appearance = page.getByRole('button', { name: '外观' })
    const size = page.getByRole('slider', { name: '对话字号' })
    const margin = page.getByRole('slider', { name: '左右留白' })
    const widths = (tab = page) =>
      tab.evaluate(() => ({
        messages: document.querySelector('.dialog > article')!.clientWidth,
        composer: document.querySelector('.composer')!.clientWidth,
      }))
    await expect(answer).toContainText('伦敦当地时间为')
    const original = await widths()
    const other = await context.newPage()
    await other.goto(page.url())
    const synced = other.locator('.answer .markdown p').first()
    await expect(synced).toHaveCSS('font-size', '14px')
    await appearance.click()
    await expect(size).toHaveValue('14')
    await expect(margin).toHaveAttribute('aria-valuetext', '较窄')
    await size.press('ArrowRight')
    await expect(user).toHaveCSS('font-size', '15px')
    await expect(answer).toHaveCSS('font-size', '15px')
    await expect(input).toHaveCSS('font-size', '16px')
    await expect(margin).toHaveValue('1')
    expect(await widths()).toEqual(original)
    await margin.press('ArrowRight')
    await expect(margin).toHaveAttribute('aria-valuetext', '标准')
    await expect(size).toHaveValue('15')
    const narrower = await widths()
    expect(narrower.messages).toBeLessThan(original.messages)
    expect(narrower.composer).toBeLessThan(original.composer)
    await expect(synced).toHaveCSS('font-size', '15px')
    await expect.poll(() => widths(other)).toEqual(narrower)
    await page.reload()
    await expect(answer).toHaveCSS('font-size', '15px')
    expect(await widths()).toEqual(narrower)
    await appearance.click()
    await page.getByRole('button', { name: '恢复默认字号' }).click()
    await expect(size).toHaveValue('14')
    await expect(user).toHaveCSS('font-size', '14px')
    await expect(margin).toHaveValue('2')
    await page.getByRole('button', { name: '恢复默认留白' }).click()
    await expect(margin).toHaveAttribute('aria-valuetext', '较窄')
    expect(await widths()).toEqual(original)
    await expect(synced).toHaveCSS('font-size', '14px')
    await expect.poll(() => widths(other)).toEqual(original)
    await other.close()
  })
})

test('侧栏按本地日期分组，跨午夜和切到归档后更新分组', async ({ page }) => {
  await run(async (origin) => {
    const midnight = await page.evaluate(() => new Date(2026, 0, 2).getTime())
    await page.clock.install({ time: midnight - 30_000 })
    await page.route('**/api/conversations', (route) =>
      route.fulfill({
        json: [
          { conversationId: 'a', title: '昨晚', updated: midnight - 86_400_001 },
          { conversationId: 'b', title: '今早', updated: midnight - 86_400_000 },
          { conversationId: 'c', title: '今晚', updated: midnight - 60_000 },
          { conversationId: 'd', title: '已结束', updated: midnight - 90_000, archived: true },
        ],
      }),
    )
    await page.goto(origin)
    const groups = page.locator('nav .conversation-row[data-day]')
    await expect(groups).toHaveText(['今晚', '昨晚'])
    await expect(groups.first()).toHaveAttribute('data-day', '今天')
    await expect(groups.last()).toHaveAttribute('data-day', '昨天')
    await page.clock.fastForward(31_000)
    await expect(groups.first()).toHaveAttribute('data-day', '昨天')
    await expect(groups.last()).toHaveAttribute('data-day', '更早')
    await page.getByRole('button', { name: /已归档/ }).click()
    await expect(groups).toHaveText(['已结束'])
    await expect(groups).toHaveAttribute('data-day', '昨天')
  })
})

test('外观偏好损坏或存储不可写时仍可在当前页面切换', async ({ page }) => {
  await run(async (origin) => {
    await page.addInitScript(() => {
      localStorage.setItem('aria.theme', 'unknown')
      localStorage.setItem('aria.simple', 'no')
      localStorage.setItem('aria.messageSize', '21')
      localStorage.setItem('aria.messageMargin', '-1')
      const save = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === 'aria.theme' || key === 'aria.messageSize')
          throw new DOMException('Unavailable', 'QuotaExceededError')
        save.call(this, key, value)
      }
    })
    await page.goto(origin)
    await expect(page.locator('.prompts')).toBeVisible()
    await page.getByRole('button', { name: '外观' }).click()
    await expect(page.getByRole('radio', { name: '冰川蓝' })).toBeChecked()
    const size = page.getByRole('slider', { name: '对话字号' })
    await expect(size).toHaveValue('14')
    await expect(page.getByRole('slider', { name: '左右留白' })).toHaveAttribute('aria-valuetext', '较窄')
    await size.press('Home')
    await expect(size).toHaveValue('13')
    await expect(page.getByText(/无法保存到本机/)).toBeVisible()
    await page.getByRole('radio', { name: '深海夜色' }).check()
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark')
    await expect(page.getByText(/无法保存到本机/)).toBeVisible()
  })
})

test('设置独立导航、前进后退和返回对话保留会话及草稿，直达链接保留助手', async ({ page }) => {
  await run(async (origin) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const section = (name: string) => page.getByRole('link', { name, exact: true })
    const title = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
    const input = page.getByLabel('发送消息')
    await page.goto(origin + '/?assistant=life')
    await input.fill('伦敦现在几点？')
    await input.press('Enter')
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
    const conversation = page.url()
    await input.fill('请保留我的草稿')
    await expect(button('设置与审计')).toHaveCount(0)
    await button('设置').click()
    await expect(title('设置概览')).toBeVisible()
    const overview = page.locator('.settings-home')
    await expect(overview.getByRole('heading')).toHaveText(['Web 工作区', '生活助手'])
    await expect(overview.locator('strong')).toHaveText(['模型', '目录与权限', '插件'])
    await expect(overview).toContainText('本地演示')
    await expect(overview).not.toContainText('MCP')
    await expect(page.getByRole('navigation', { name: '设置', exact: true }).getByRole('link')).toHaveText([
      '设置概览',
      '模型',
      '目录与权限',
      '插件',
    ])
    await button('返回对话').click()
    await expect(input).toHaveValue('请保留我的草稿')
    await openSettings(page, '模型')
    await expect(title('模型')).toBeVisible()
    await expect(page).toHaveURL(/page=models/)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(input).not.toBeVisible()
    await expect(button('新增模型')).toBeVisible()
    await expect(button('生成配对码')).toHaveCount(0)
    await expect(section('目录与权限')).toBeVisible()
    await button('返回对话').click()
    await expect(input).toHaveValue('请保留我的草稿')
    await openSettings(page, '目录与权限')
    await expect(section('模型')).toBeVisible()
    await expect(title('目录与权限')).toBeVisible()
    await expect(page.getByText(/此工作区没有已连接的电脑/)).toBeVisible()
    await expect(button('生成配对码')).toHaveCount(0)
    await expect(page).toHaveURL(/page=devices/)
    await section('插件').click()
    await expect(title('插件')).toBeVisible()
    await expect(section('插件')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('region', { name: '插件管理' })).toContainText('生活助手')
    await expect(page).toHaveURL(/page=plugins/)
    await expect(button('新增模型')).toHaveCount(0)
    await expect(page.getByRole('region', { name: '从本机安装' })).toHaveCount(0)
    const pluginUrl = page.url()
    await expect(page.getByRole('link', { name: /内容仓库|资源中心/ })).toHaveCount(0)
    await expect(button('已安装插件')).toHaveAttribute('aria-current', 'page')
    await button('资源中心').click()
    await expect(page).toHaveURL(/page=plugins&tab=resources/)
    await expect(title('插件')).toBeVisible()
    await expect(section('插件')).toHaveAttribute('aria-current', 'page')
    await expect(button('资源中心')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByLabel('资源中心地址')).toHaveValue('')
    await expect(page.locator('.space-title')).toContainText('生活助手')
    await page.goBack()
    await expect(page).toHaveURL(pluginUrl)
    await expect(button('已安装插件')).toHaveAttribute('aria-current', 'page')
    await page.goForward()
    await expect(button('资源中心')).toHaveAttribute('aria-current', 'page')
    await page.goBack()
    await page.goBack()
    await expect(title('目录与权限')).toBeVisible()
    await page.goForward()
    await expect(title('插件')).toBeVisible()
    await button('返回对话').click()
    await expect(page).toHaveURL(conversation)
    await expect(input).toHaveValue('请保留我的草稿')
    await expect(button('设置快捷菜单')).toBeFocused()
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
    await page.goto(pluginUrl)
    await page.reload()
    await expect(title('插件')).toBeVisible()
    await button('返回对话').click()
    await openSettings(page, '模型')
    await expect(title('模型')).toBeVisible()
    await button('返回对话').click()
    await expect(page).toHaveURL(conversation)
    await expect(page.getByLabel('切换助手')).toHaveValue('life')
    await expect(page.getByText(/伦敦当地时间为/)).toBeVisible()
  })
})

test('资源中心在小窗与大窗使用同一入口，返回保留草稿且浏览不连接外部来源', async ({ page }) => {
  await run(async (origin) => {
    const changes: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/api/library') && request.method() !== 'GET') changes.push(request.method())
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin + '/?assistant=life')
    await page.getByLabel('发送消息').fill('切换插件页不丢失')
    await openSettings(page, '插件')
    await button('资源中心').click()
    await expect(page.getByLabel('资源中心地址')).toBeVisible()
    for (const width of [320, 390, 768, 900, 1280]) {
      await page.setViewportSize({ width, height: 680 })
      await expect(button('资源中心')).toHaveAttribute('aria-current', 'page')
      await expect(page.getByRole('navigation', { name: '插件分类' })).toBeInViewport()
      await expect(page.getByRole('navigation', { name: '设置' }).getByText(/资源中心|内容仓库/)).toHaveCount(0)
      expect(await page.locator('.space-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    await button('返回对话').click()
    await expect(page.getByLabel('发送消息')).toHaveValue('切换插件页不丢失')
    await expect(page).toHaveURL(origin + '/?assistant=life')
    expect(changes).toEqual([])
  })
})

test('插件管理按助手隔离，保存立即刷新命令，窄屏可查看审计和单独停用工具', async ({ page }) => {
  await run(async (origin) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(origin)
    const plugins = async () => {
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.getByRole('button', { name: '展开侧栏' }).click()
      await openSettings(page, '插件')
    }
    await plugins()
    const panel = page.getByRole('region', { name: '插件管理' })
    const clock = panel.getByRole('switch', { name: '插件 clock', exact: true })
    await expect(clock).toBeChecked()
    await clock.click()
    await expect(clock).not.toBeChecked()
    const filter = panel.getByLabel('筛选插件')
    await filter.selectOption('enabled')
    await expect(clock).toHaveCount(0)
    await filter.selectOption('disabled')
    await expect(clock).not.toBeChecked()
    await filter.selectOption('all')
    await panel.getByText('变更记录', { exact: false }).click()
    await expect(panel.getByText(/停用插件 · clock/)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.prompts')).not.toContainText('世界时钟')
    await page.reload()
    await plugins()
    await expect(clock).not.toBeChecked()
    await panel.getByRole('button', { name: '查看文件检索详情' }).click()
    const read = panel.getByRole('switch', { name: '工具 files.read' })
    await read.click()
    await expect(read).not.toBeChecked()
    await expect(panel.getByRole('switch', { name: '工具 files.search' })).toBeChecked()
    expect(await page.locator('.space-scroll').evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await page.getByLabel('切换助手').selectOption('life')
    await expect(page.locator('.prompts')).toContainText('世界时钟')
    await plugins()
    await expect(clock).toBeChecked()
  })
})
test('演示流式回复中途刷新与停止，后续 Markdown 渲染安全，历史只保存完整回复', async ({ page }) => {
  await run(async (origin) => {
    await page.goto(origin)
    const box = page.getByRole('textbox', { name: '发送消息' })
    const send = async (text: string) => {
      await box.fill(text)
      await box.press('Enter')
    }
    const live = page.getByLabel('正在生成回复')
    await send('演示 Markdown')
    await expect(live).toBeVisible()
    await page.reload()
    await expect(live).toBeVisible()
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await expect(live).toHaveCount(0)
    await expect(page.getByText('已执行 /stop', { exact: false })).toBeVisible()
    const url = origin + '/api/conversations/' + new URL(page.url()).searchParams.get('chat')
    expect((await (await page.request.get(url)).json()).messages).toHaveLength(1)
    await send('演示 Markdown')
    const answer = page.locator('.answer:not(.streaming)')
    await expect(answer.locator('table')).toBeVisible()
    await expect(answer.locator('pre code')).toBeVisible()
    await expect(answer.locator('strong').first()).toBeVisible()
    await page.reload()
    await expect(answer.locator('table')).toBeVisible()
    await send(
      '润色邮件：**加粗** [恶意链接](javascript:alert%281%29) ![远程图片](https://example.invalid/secret.png) <script>alert(1)</script>',
    )
    await expect(answer.last().locator('strong')).toHaveText('加粗')
    await expect(answer.last().locator('a,script,img[src*="invalid"]')).toHaveCount(0)
  })
})
test('OpenAI 兼容入口实时预览，跨会话隔离，停止会中断上游并保留下一条草稿', async ({ page }) => {
  let closed = false
  let decisions = 0
  const model = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const data = JSON.parse(body)
    if (!data.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [
                  {
                    type: 'function',
                    id: 'intent',
                    function: { name: 'aria_intent', arguments: '{"keywords":[],"relation":"new"}' },
                  },
                ],
              },
            },
          ],
        }),
      )
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frame = (delta: unknown, finish_reason: string | null = null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    frame({ content: '隐藏内容', reasoning_content: '内部信息' })
    decisions++
    frame({
      tool_calls: [
        {
          index: 0,
          type: 'function',
          id: 'answer',
          function: {
            name: 'aria_finish',
            arguments: decisions === 1 ? '{"text":"实时正文' : '{"text":"**正式答复**"}',
          },
        },
      ],
    })
    if (decisions === 1) {
      res.on('close', () => {
        closed = true
      })
      return
    }
    frame({}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  })
  const host = 'http://127.0.0.1:' + (await listen(model))
  try {
    await run(
      async (origin) => {
        await page.goto(origin)
        const box = page.getByRole('textbox', { name: '发送消息' })
        await box.fill('今天聊聊数学')
        await box.press('Enter')
        const live = page.getByLabel('正在生成回复')
        await expect(live).toHaveText('实时正文')
        const first = page.url()
        await page.goto(origin)
        await expect(live).toHaveCount(0)
        await page.goto(first)
        await expect(live).toHaveText('实时正文')
        await box.fill('换个话题')
        await openSettings(page, '模型')
        await expect(page.getByRole('heading', { level: 1, name: '模型' })).toBeVisible()
        await expect(page.locator('.workspace')).not.toBeVisible()
        await page.goBack()
        await expect(page).toHaveURL(first)
        await expect(live).toHaveText('实时正文')
        await expect(box).toHaveValue('换个话题')
        expect(closed).toBe(false)
        await page.getByRole('button', { name: '停止', exact: true }).click()
        await expect.poll(() => closed).toBe(true)
        await expect(live).toHaveCount(0)
        await expect(box).toHaveValue('换个话题')
        await box.press('Enter')
        await expect(page.locator('.answer:not(.streaming) strong')).toHaveText('正式答复')
        await expect(page.locator('article')).not.toContainText(/隐藏内容|实时正文|内部信息/)
        await page.getByRole('tab', { name: '调用链路' }).click()
        const trace = page.getByRole('tabpanel', { name: '调用链路' })
        await trace.getByRole('button', { name: '思考', exact: true }).click()
        const thought = trace.locator('.trace-row')
        await expect(thought).toHaveCount(1)
        await thought.click()
        const detail = trace.getByRole('region', { name: '事件详情' })
        await expect(detail).toContainText('内部信息')
        await expect(detail).not.toContainText(/隐藏内容|实时正文/)
        await detail.getByRole('button', { name: '输出', exact: true }).click()
        await expect(detail).toContainText('正式答复')
        expect(decisions).toBe(2)
      },
      {
        ARIA_MODEL_MODE: 'openai',
        ARIA_OPENAI_BASE_URL: host + '/v1',
        ARIA_OPENAI_API_KEY: 'test',
        ARIA_ALLOWED_PRIVATE_ORIGINS: host,
      },
    )
  } finally {
    model.closeAllConnections()
    model.close()
  }
})
test('创建插件默认出现在命令菜单，生成可复制的 JSON，停用后从菜单移除', async ({ page }) => {
  await run(async (origin) => {
    await page.goto(origin)
    const input = page.getByRole('textbox', { name: '发送消息' })
    const command = page.getByRole('button', { name: /\/skill plugin\.create/ })
    await input.fill('/')
    await command.click()
    await expect(input).toHaveValue('/skill plugin.create')
    await input.press('Enter')
    await expect(page.getByText('已执行 /skill plugin.create', { exact: true })).toBeVisible()
    await expect(input).toBeEmpty()
    await input.fill('帮我创建一个插件')
    await input.press('Enter')
    const reply = page.getByRole('radiogroup', { name: '回复选项' })
    await expect(reply).toBeVisible()
    await page.reload()
    await expect(reply).toBeVisible()
    await page.setViewportSize({ width: 320, height: 520 })
    await expect(reply).toBeInViewport({ ratio: 1 })
    await input.fill('保留记录中的负责人')
    await reply.getByRole('radio', { name: '分文件源码' }).check()
    await expect(input).toHaveValue('分文件源码\n保留记录中的负责人')
    await reply.getByRole('radio', { name: '分文件源码' }).press('ArrowLeft')
    await expect(reply.getByRole('radio', { name: 'JSON 插件包' })).toBeChecked()
    await expect(input).toHaveValue('JSON 插件包\n保留记录中的负责人')
    await page.setViewportSize({ width: 1280, height: 720 })
    await input.press('Enter')
    const code = page.locator('.answer .code-block')
    await expect(code.getByRole('button', { name: '复制代码' })).toBeVisible()
    await expect(reply).toHaveCount(0)
    const pkg = JSON.parse(await code.locator('code').innerText())
    expect(pkg.files).toContainEqual({ path: 'manifest.yaml', text: expect.any(String) })
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await openSettings(page, '插件')
    const toggle = page.getByRole('switch', { name: '插件 plugin', exact: true })
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await page.keyboard.press('Escape')
    await input.fill('/')
    await expect(page.getByRole('button', { name: /\/skill writing\.polish/ })).toBeVisible()
    await expect(command).toHaveCount(0)
  })
})
test('另一窗口改动后，陈旧开关不会覆盖策略，回到前台刷新可用命令', async ({ page }) => {
  await run(async (origin) => {
    await page.goto(origin)
    const plugins = async () => {
      if ((page.viewportSize()?.width ?? 0) <= 760) await page.getByRole('button', { name: '展开侧栏' }).click()
      await openSettings(page, '插件')
    }
    const panel = page.getByRole('region', { name: '插件管理' })
    const clock = panel.getByRole('switch', { name: '插件 clock' })
    await plugins()
    await expect(clock).toBeChecked()
    const { csrf } = await (await page.request.get(origin + '/api/session')).json()
    const change = async (enabled: boolean) => {
      const { revision } = await (await page.request.get(origin + '/api/plugins')).json()
      const response = await page.request.post(origin + '/api/plugins', {
        data: { id: 'clock', enabled, revision },
        headers: { Origin: origin, 'X-CSRF-Token': csrf },
      })
      expect(response.status()).toBe(200)
    }
    await change(false)
    await panel.getByRole('switch', { name: '插件 writing' }).click()
    await expect(panel.getByRole('alert')).toContainText('策略或任务已变化')
    await expect(clock).not.toBeChecked()
    await expect(panel.getByRole('switch', { name: '插件 writing' })).toBeChecked()
    await page.keyboard.press('Escape')
    await expect(page.locator('.prompts')).not.toContainText('世界时钟')
    await change(true)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('.prompts')).toContainText('世界时钟')
  })
})
test('模型入口可新增、测试、切换服务端默认与助手覆盖，凭据不回显且不丢草稿', async ({ page }) => {
  const received: string[] = []
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    expect(JSON.parse(raw).model).toBe('my-model')
    received.push(String(req.headers['x-api-key']))
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ content: [{ type: 'text', text: '{"ok":true}' }], stop_reason: 'end_turn' }))
  })
  const host = 'http://127.0.0.1:' + (await listen(model))
  try {
    await run(
      async (origin) => {
        await page.setViewportSize({ width: 390, height: 844 })
        await page.goto(origin)
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const field = (name: string) => page.getByLabel(name, { exact: true })
        await field('发送消息').fill('保留这条草稿')
        const open = async () => {
          await button('展开侧栏').click()
          await openSettings(page, '模型')
        }
        await open()
        const sent: string[] = []
        page.on('request', (req) => {
          if (req.method() === 'POST' && req.url().includes('/api/models')) sent.push(req.postData() ?? '')
        })
        await button('新增模型').click()
        await field('提供方名称').fill('我的模型')
        await field('接口格式').selectOption('anthropic')
        await field('API 根地址').fill(host + '/v1')
        await field('默认模型').fill('my-model')
        await field('API Key').fill('test-only-credential')
        await button('保存到本地').click()
        await expect(button('发布 我的模型')).toBeVisible()
        expect(sent).toEqual([])
        await button('默认设置').click()
        await expect(field('服务端默认模型')).not.toContainText('我的模型')
        await button('本机直连').click()
        await button('发布 我的模型').click()
        await expect(page.getByRole('alertdialog')).toContainText('API Key')
        await button('取消').click()
        expect(sent).toEqual([])
        expect(received).toEqual([])
        await button('发布 我的模型').click()
        await button('确认发布').click()
        await expect(button('编辑 我的模型')).toBeVisible()
        await expect(page.getByRole('status')).toContainText('使用范围未改变')
        await expect(page.locator('.model-overview')).toContainText('aria-demo')
        await button('本机直连').click()
        await expect(button('本机使用 我的模型')).toBeEnabled()
        await button('服务端模型').click()
        await expect(button('发布 我的模型')).toHaveCount(0)
        expect(received).toEqual([])
        expect(sent).toHaveLength(1)
        await button('测试连接 我的模型').click()
        await expect(page.getByText('我的模型 · 连接正常', { exact: true })).toBeVisible()
        expect(received).toEqual(['test-only-credential'])
        expect(JSON.parse(sent[1]!)).toEqual({ id: expect.any(String), revision: 1 })
        expect(await page.locator('.space-scroll').evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
        const stale = await page.context().newPage()
        await stale.goto(origin)
        await stale.getByLabel('发送消息').fill('这段文字不应发送给新入口')
        await button('默认设置').click()
        await field('服务端默认模型').selectOption({ label: '我的模型 · my-model' })
        await button('保存服务端默认').click()
        await expect(page.getByRole('alertdialog')).toContainText('历史')
        await button('确认切换').click()
        await expect(page.locator('.active-models')).toContainText('my-model')
        await stale.getByLabel('发送消息').press('Enter')
        await expect(stale.getByText(/模型已在其他窗口变更/)).toBeVisible()
        await expect(stale.getByRole('button', { name: '选择会话模型' })).toContainText('my-model')
        await expect(stale.getByLabel('发送消息')).toHaveValue('这段文字不应发送给新入口')
        expect(received).toHaveLength(1)
        await stale.close()
        await button('服务端模型').click()
        await button('编辑 我的模型').click()
        await expect(field('API Key')).toHaveValue('')
        expect(await page.locator('.space-scroll').innerHTML()).not.toContain('test-only-credential')
        const beforeEditing = sent.length
        await field('默认模型').fill('edited-model')
        await button('保存到本地').click()
        await expect(button('发布 我的模型')).toBeEnabled()
        await button('默认设置').click()
        await expect(page.locator('.active-models')).toContainText('my-model')
        await expect(field('服务端默认模型')).not.toContainText('edited-model')
        await button('本机直连').click()
        await button('删除本机模型 我的模型').click()
        await button('确认删除本机模型').click()
        await expect(page.locator('.model-manager [role=status]')).toContainText('本机配置已删除')
        await expect(button('发布 我的模型')).toHaveCount(0)
        expect(sent).toHaveLength(beforeEditing)
        await button('默认设置').click()
        await field('工作助手对话模型').selectOption('demo')
        await button('保存助手配置').click()
        await button('确认切换').click()
        await expect(page.locator('.active-models')).toContainText('本地演示')
        await page.keyboard.press('Escape')
        await expect(field('发送消息')).toHaveValue('保留这条草稿')
        await page.reload()
        await expect(page.getByRole('button', { name: '选择会话模型' })).toContainText('本地演示')
        await field('切换助手').selectOption('life')
        await expect(page.getByRole('button', { name: '选择会话模型' })).toContainText('my-model')
        await open()
        await button('服务端模型').click()
        await expect(button('删除 我的模型')).toHaveText('删除')
        await expect(button('删除 本地演示')).toHaveCount(0)
        await expect(page.locator('.model-manager')).toContainText('内置')
        await button('编辑 我的模型').click()
        await field('提供方名称').fill('待发布的修订')
        await button('保存到本地').click()
        await expect(button('发布 待发布的修订')).toBeEnabled()
        const count = sent.length
        await button('服务端模型').click()
        await button('删除 我的模型').click()
        const deletion = page.getByRole('alertdialog')
        await expect(deletion).toContainText('服务端默认')
        await expect(deletion).toContainText('生活助手')
        await expect(deletion).not.toContainText('工作助手')
        await expect(deletion).toContainText('本机配置')
        await expect(button('确认删除模型')).toBeDisabled()
        await field('替代模型').selectOption('demo')
        await button('取消').click()
        expect(sent).toHaveLength(count)
        await expect(button('编辑 我的模型')).toBeVisible()
        await button('删除 我的模型').click()
        await expect(field('替代模型')).toHaveValue('')
        await field('替代模型').selectOption('demo')
        await button('确认删除模型').click()
        await expect(page.locator('.model-manager [role=status]')).toContainText('已删除')
        await expect(button('编辑 我的模型')).toHaveCount(0)
        await button('本机直连').click()
        await expect(button('发布 待发布的修订')).toBeDisabled()
        await expect(page.locator('.local-draft')).toContainText('原入口已删除')
        await button('默认设置').click()
        await expect(page.locator('.active-models')).toContainText('本地演示')
        await expect(field('服务端默认模型')).toHaveValue('demo')
        expect(sent).toHaveLength(count + 1)
        expect(JSON.parse(sent.at(-1)!)).toEqual({
          kind: 'delete',
          id: expect.any(String),
          revision: expect.any(Number),
          confirm: true,
          replacementId: 'demo',
        })
        await page.reload()
        await expect(page).toHaveURL(/page=models/)
        await expect(button('删除本机模型 待发布的修订')).toHaveText('删除')
        await button('服务端模型').click()
        await expect(button('编辑 我的模型')).toHaveCount(0)
        await button('默认设置').click()
        await expect(page.locator('.active-models')).toContainText('本地演示')
        await button('恢复启动配置').click()
        await expect(page.getByRole('alertdialog')).toContainText('本地演示')
        await button('确认切换').click()
        await expect(field('服务端默认模型')).toHaveValue('')
        await expect(field('服务端默认压缩模型')).toHaveValue('')
        await expect(button('恢复启动配置')).toHaveCount(0)
        await button('本机直连').click()
        await button('编辑本机模型 待发布的修订').click()
        await expect(page.locator('.model-editor')).toContainText('作为新入口发布')
        await field('API Key').fill('new-test-credential')
        await button('保存到本地').click()
        await button('发布 待发布的修订').click()
        await button('确认发布').click()
        await button('删除 待发布的修订').click()
        await expect(field('替代模型')).toHaveCount(0)
        await button('确认删除模型').click()
        await expect(page.locator('.model-manager [role=status]')).toContainText('已删除')
        expect(JSON.parse(sent.at(-1)!)).not.toHaveProperty('replacementId')
        expect(received).toHaveLength(1)
      },
      { ARIA_ALLOWED_PRIVATE_ORIGINS: host },
    )
  } finally {
    model.closeAllConnections()
    model.close()
  }
})

test('服务端启动默认覆盖旧变量，分开调用对话与压缩模型且不暴露环境凭据', async ({ page }) => {
  const calls: { path?: string | undefined; model: string; key: string }[] = []
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({
      path: req.url,
      model: JSON.parse(raw).model,
      key: String(req.headers.authorization ?? req.headers['x-api-key']),
    })
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify(
        req.url?.endsWith('/messages')
          ? { content: [{ type: 'text', text: '{"ok":true}' }], stop_reason: 'end_turn' }
          : { choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] },
      ),
    )
  })
  const host = 'http://127.0.0.1:' + (await listen(upstream))
  try {
    await run(
      async (origin) => {
        await page.goto(origin)
        await expect(page.getByRole('button', { name: '选择会话模型' })).toContainText('chat-model')
        await openSettings(page, '模型')
        const panel = page.locator('.settings')
        await page.getByRole('button', { name: '默认设置', exact: true }).click()
        await expect(panel).toContainText('summary-model')
        await panel.getByText('测试对话连接').click()
        await expect(panel).toContainText('对话入口连接正常')
        await panel.getByText('测试压缩连接').click()
        await expect(panel).toContainText('压缩入口连接正常')
        expect(calls).toEqual([
          { path: '/v1/chat/completions', model: 'chat-model', key: 'Bearer test-openai-token' },
          { path: '/v1/messages', model: 'summary-model', key: 'test-anthropic-token' },
        ])
        const info = await (await page.request.get(origin + '/api/models')).json()
        expect(info.effective).toEqual({ main: 'openai', compact: 'anthropic' })
        expect(JSON.stringify(info)).not.toContain('test-openai-token')
        expect(JSON.stringify(info)).not.toContain('test-anthropic-token')
      },
      {
        ARIA_DEFAULT_MODEL: 'openai',
        ARIA_MODEL_MODE: 'demo',
        ARIA_DEFAULT_COMPACT_MODEL: 'anthropic',
        ARIA_COMPACT_MODEL_MODE: 'demo',
        ARIA_ALLOWED_PRIVATE_ORIGINS: host,
        ARIA_OPENAI_BASE_URL: host + '/v1',
        ARIA_OPENAI_MODEL: 'chat-model',
        ARIA_OPENAI_API_KEY: 'test-openai-token',
        ARIA_ANTHROPIC_BASE_URL: host + '/v1',
        ARIA_ANTHROPIC_MODEL: 'summary-model',
        ARIA_ANTHROPIC_API_KEY: 'test-anthropic-token',
      },
    )
  } finally {
    upstream.closeAllConnections()
    upstream.close()
  }
})

test('本地草稿加密保存、刷新恢复和删除，拒绝覆盖新版本，发布失败时保留', async ({ page, browser }) => {
  await run(async (origin) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const requests: string[] = []
    page.on('request', (r) => requests.push([r.url(), r.postData(), JSON.stringify(r.headers())].join('\n')))
    const open = async (p: typeof page) => {
      await p.goto(origin)
      if ((p.viewportSize()?.width ?? 0) <= 760) await p.getByRole('button', { name: '展开侧栏' }).click()
      await openSettings(p, '模型')
      await expect(p.getByRole('button', { name: '新增模型' })).toBeEnabled()
    }
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const field = (name: string) => page.getByLabel(name, { exact: true })
    const panel = async () => (await page.request.get(origin + '/api/models')).json()
    const initial = await panel()
    await open(page)
    await button('新增模型').click()
    await field('提供方名称').fill('备用草稿')
    await field('默认模型').fill('draft-only-model')
    await page.locator('.model-advanced summary').click()
    await field('代理地址').fill('https://offline.example.org')
    await field('代理认证').fill('private:test-proxy-credential')
    await field('API Key').fill('private-test-api-key')
    await button('保存到本地').click()
    await expect(button('发布 备用草稿')).toBeVisible()
    const persisted = await page.evaluate(async () => {
      const get = <T>(req: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
      const db = await get(indexedDB.open('aria-model-drafts'))
      try {
        const tx = db.transaction(['drafts', 'keys'])
        const rows = await get(tx.objectStore('drafts').getAll())
        const key = await get(tx.objectStore('keys').get('owner'))
        return {
          fields: Object.keys(rows[0]).sort(),
          sealed: rows[0].encrypted instanceof ArrayBuffer,
          exportable: key.extractable,
          other: JSON.stringify([localStorage, sessionStorage]),
        }
      } finally {
        db.close()
      }
    })
    expect(persisted).toMatchObject({
      fields: ['encrypted', 'iv', 'localId', 'version'],
      sealed: true,
      exportable: false,
    })
    const separate = await browser.newPage()
    try {
      await open(separate)
      await expect(separate.locator('.local-draft')).toHaveCount(0)
    } finally {
      await separate.close()
    }
    await open(page)
    await expect(button('发布 备用草稿')).toBeVisible()
    const older = await page.context().newPage()
    await open(older)
    await older.getByRole('button', { name: '发布 备用草稿' }).click()
    await button('编辑本机模型 备用草稿').click()
    await expect(field('默认模型')).toHaveValue('draft-only-model')
    await expect(field('API Key')).toHaveValue('')
    await expect(field('代理认证')).toHaveValue('')
    await field('提供方名称').fill('本地更新')
    await button('保存到本地').click()
    await expect(button('发布 本地更新')).toBeVisible()
    await older.getByRole('button', { name: '确认发布' }).click()
    await expect(older.locator('.model-manager [role=alert]')).toContainText('其他窗口')
    await older.close()
    await button('发布 本地更新').click()
    await expect(page.locator('.model-confirm')).toContainText('offline.example.org')
    await expect(page.locator('.model-confirm')).not.toContainText('private-test-api-key')
    expect(await panel()).toEqual(initial)
    for (const secret of [
      '备用草稿',
      'draft-only-model',
      'offline.example.org',
      'test-proxy-credential',
      'private-test-api-key',
    ]) {
      expect(requests.join('\n')).not.toContain(secret)
      expect(persisted.other).not.toContain(secret)
    }
    // A preflight warning is already visible. Wait for the server response, not that warning.
    await expect(page.getByRole('alertdialog')).toContainText('代理未获服务端放行')
    const rejected = page.waitForResponse(
      (r) => r.url().startsWith(origin + '/api/models') && r.request().method() === 'POST',
    )
    await button('确认发布').click()
    expect((await rejected).status()).toBe(400)
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expect(page.locator('.model-manager [role=alert]')).toContainText('未获服务端放行')
    expect(requests.filter((r) => r.includes('private-test-api-key'))).toHaveLength(1)
    expect(requests.filter((r) => r.includes('test-proxy-credential'))).toHaveLength(1)
    await open(page)
    await button('删除本机模型 本地更新').click()
    await button('确认删除本机模型').click()
    await expect(page.locator('.model-manager [role=status]')).toContainText('本机配置已删除')
    await expect(page.locator('.local-draft')).toHaveCount(0)
    await open(page)
    await expect(page.locator('.local-draft')).toHaveCount(0)
    expect(await panel()).toEqual(initial)
    expect(requests.filter((r) => r.includes('private-test-api-key'))).toHaveLength(1)
  })
})

test('草稿存储不可用时保留编辑内容，不上传也不回退明文', async ({ page }) => {
  await run(async (origin) => {
    await page.addInitScript(() =>
      Object.defineProperty(window, 'indexedDB', {
        get() {
          throw Error('storage blocked')
        },
      }),
    )
    const sent: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST') sent.push(r.url())
    })
    await page.goto(origin)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await openSettings(page, '模型')
    await button('新增模型').click()
    await page.getByLabel('提供方名称').fill('保留草稿')
    await page.getByLabel('API Key', { exact: true }).fill('only-on-this-device')
    await button('保存到本地').click()
    await expect(page.locator('.model-editor [role=alert]')).toContainText('加密存储不可用')
    await expect(page.getByLabel('提供方名称')).toHaveValue('保留草稿')
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
      'only-on-this-device',
    )
    expect(sent).toEqual([])
  })
})

test('对话可选择模型并保留草稿，跨窗口切换需要核对，其他会话跟随默认', async ({ page }) => {
  const calls: string[] = []
  const gateway = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw)
    calls.push(input.model)
    const fn =
      input.tools[0].function.name === 'aria_intent'
        ? { name: 'aria_intent', arguments: '{"keywords":[],"relation":"new"}' }
        : { name: 'aria_finish', arguments: '{"text":"会话专用回复"}' }
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [
          { message: { tool_calls: [{ id: 'call', type: 'function', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      }),
    )
  })
  const host = 'http://127.0.0.1:' + (await listen(gateway))
  try {
    await run(
      async (origin) => {
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const picker = button('选择会话模型')
        const box = page.getByLabel('发送消息')
        await page.setViewportSize({ width: 375, height: 670 })
        await page.goto(origin)
        await box.fill('保留到选完模型')
        await picker.click()
        await button('模型设置').click()
        await expect(page.getByRole('heading', { name: '模型', exact: true })).toBeVisible()
        await button('返回对话').click()
        await expect(box).toHaveValue('保留到选完模型')
        await picker.click()
        await page
          .locator('.picker-list')
          .getByRole('button', { name: /服务端 · openai/ })
          .click()
        await expect(page.getByRole('dialog')).toContainText(new URL(host).host)
        await button('选用模型').click()
        await expect(picker).toContainText('chat-only')
        await expect(box).toHaveValue('保留到选完模型')
        expect(calls).toEqual([])
        await box.press('Enter')
        await expect(page.locator('.answer')).toContainText('会话专用回复')
        expect(calls).toEqual(['chat-only', 'chat-only'])
        await page.reload()
        await expect(picker).toContainText('chat-only')
        const old = await page.context().newPage()
        await old.goto(page.url())
        await expect(old.getByLabel('选择会话模型')).toContainText('chat-only')
        await old.getByLabel('发送消息').fill('旧窗口待发')
        await picker.click()
        await page.getByRole('button', { name: /跟随助手默认/ }).click()
        await button('确认切换').click()
        await expect(picker).toContainText('本地演示')
        await old.getByLabel('发送消息').press('Enter')
        await expect(old.getByText(/模型已在其他窗口变更/)).toBeVisible()
        await expect(old.getByLabel('发送消息')).toHaveValue('旧窗口待发')
        await expect(old.getByLabel('选择会话模型')).toContainText('本地演示')
        await old.close()
        await button('展开侧栏').click()
        await button('新对话').click()
        await expect(picker).toContainText('本地演示')
        expect(calls).toHaveLength(2)
        const other = await page.context().newPage()
        await other.goto(origin)
        await other.getByLabel('发送消息').fill('另一窗口的草稿')
        await box.fill('新对话的草稿')
        await picker.click()
        await button('设为新对话默认 chat-only').click()
        await expect(picker).toContainText('本地演示')
        await expect(box).toHaveValue('新对话的草稿')
        expect(page.url()).not.toContain('chat=')
        await other.getByLabel('发送消息').press('Enter')
        await expect(other.getByText(/新对话默认模型已在其他窗口更改/)).toBeVisible()
        await expect(other.getByLabel('发送消息')).toHaveValue('另一窗口的草稿')
        expect(other.url()).not.toContain('chat=')
        await other.close()
        expect(calls).toHaveLength(2)
        await page.reload()
        await expect(picker).toContainText('chat-only')
        await box.fill('按默认模型发送')
        await box.press('Enter')
        await expect(page.locator('.answer')).toContainText('会话专用回复')
        expect(calls).toHaveLength(4)
        await picker.click()
        await button('清除默认模型').click()
        await expect(picker).toContainText('chat-only')
        await page.goto(origin)
        await expect(picker).toContainText('本地演示')
      },
      {
        ARIA_MODEL_MODE: 'demo',
        ARIA_OPENAI_MODEL: 'chat-only',
        ARIA_OPENAI_API_KEY: 'local-test',
        ARIA_OPENAI_BASE_URL: host + '/v1',
        ARIA_ALLOWED_PRIVATE_ORIGINS: host,
      },
    )
  } finally {
    gateway.closeAllConnections()
    gateway.close()
  }
})

for (const format of ['openai', 'anthropic', 'openai-responses']) {
  test(format + ' 本机直连无需发布，意图和回答走本机，切换后保留加密配置', async ({ page, browser }) => {
    const pause = Promise.withResolvers<void>()
    const seen: { model: string; key: string; path: string }[] = []
    const service = createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, POST')
      res.setHeader(
        'Access-Control-Allow-Headers',
        'content-type, authorization, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
      )
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }
      let text = ''
      for await (const data of req) text += data
      const body = JSON.parse(text)
      seen.push({
        model: body.model,
        key: String(req.headers['x-api-key'] ?? req.headers.authorization),
        path: req.url ?? '',
      })
      const anthropic = format === 'anthropic'
      const intent = (body.tools?.[0]?.function?.name ?? body.tools?.[0]?.name) === 'aria_intent'
      const name = intent ? 'aria_intent' : 'aria_finish'
      if (format === 'openai' && intent) await pause.promise
      const result = intent
        ? { keywords: [], relation: 'new' }
        : { text: req.headers.origin ? '本机直连回答成功' : '服务端入口回答成功' }
      if (format === 'openai-responses') {
        expect(body.model).toBe('private-model')
        expect(body.store).toBe(false)
        expect(body.stream).toBe(true)
        expect(body.input).toBeInstanceOf(Array)
        const item = body.tools
          ? { type: 'function_call', id: 'fc_x', call_id: 'call_x', name, arguments: JSON.stringify(result) }
          : { type: 'message', content: [{ type: 'output_text', text: 'OK' }] }
        const events = [
          { type: 'response.created', response: { gatewayMetadata: 'never-forward-this' } },
          { type: 'response.output_item.added', item },
          ...(item.type === 'function_call'
            ? [{ type: 'response.function_call_arguments.delta', item_id: 'fc_x', delta: item.arguments }]
            : []),
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [{ type: 'reasoning', summary: 'never-forward-this' }, item],
              usage: { input_tokens: 4, output_tokens: 8 },
            },
          },
        ]
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
        return
      }
      if (anthropic && body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const events = [
          { type: 'message_start', message: { model: body.model, usage: { input_tokens: 4 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'x', name } },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(result) },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
          { type: 'message_stop' },
        ]
        res.end(events.map((chunk) => 'event: ' + chunk.type + '\ndata: ' + JSON.stringify(chunk) + '\n\n').join(''))
        return
      }
      if (!anthropic && body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const event = (delta: unknown, finish_reason: string | null = null) =>
          'data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
        const start = event({
          tool_calls: [{ type: 'function', index: 0, id: 'x', function: { name, arguments: JSON.stringify(result) } }],
        })
        res.write(start.slice(0, 24))
        res.end(start.slice(24) + event({}, 'tool_calls') + 'data: [DONE]\n\n')
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify(
          anthropic
            ? {
                model: body.model,
                content: body.tools
                  ? [{ type: 'tool_use', id: 'x', name, input: result }]
                  : [{ type: 'text', text: 'OK' }],
                stop_reason: body.tools ? 'tool_use' : 'end_turn',
              }
            : {
                model: body.model,
                choices: [
                  body.tools
                    ? {
                        message: {
                          tool_calls: [
                            { type: 'function', id: 'x', function: { name, arguments: JSON.stringify(result) } },
                          ],
                        },
                        finish_reason: 'tool_calls',
                      }
                    : { message: { content: 'OK' }, finish_reason: 'stop' },
                ],
              },
        ),
      )
    })
    const host = 'http://127.0.0.1:' + (await listen(service))
    try {
      await run(
        async (origin) => {
          const sent: string[] = []
          page.on('request', (r) => {
            if (r.url().startsWith(origin + '/'))
              sent.push([r.url(), r.postData(), JSON.stringify(r.headers())].join(' '))
          })
          const button = (name: string) => page.getByRole('button', { name, exact: true })
          const input = page.getByLabel('发送消息')
          await page.goto(origin)
          await input.fill('不发布也能聊天')
          await openSettings(page, '模型')
          await button('新增模型').click()
          await page.getByLabel('提供方名称').fill('本机专用入口')
          await page.getByLabel('接口格式').selectOption(format)
          await page.getByLabel('API 根地址').fill(host + '/v1')
          await page.getByLabel('默认模型', { exact: true }).fill('private-model')
          await page.getByLabel('API Key', { exact: true }).fill('local-only-key')
          await button('保存到本地').click()
          await button('本机测试 本机专用入口').click()
          await expect(page.getByRole('status')).toContainText('本机直连正常')
          await button('本机使用 本机专用入口').click()
          await expect(page.getByRole('dialog')).toContainText('密钥只发给模型服务')
          await expect(page).toHaveURL(/page=models/)
          await page.keyboard.press('Escape')
          await expect(button('本机使用 本机专用入口')).toBeVisible()
          await button('本机使用 本机专用入口').click()
          await button('选用模型').click()
          await expect(button('选择会话模型')).toContainText('private-model')
          await expect(input).toHaveValue('不发布也能聊天')
          await input.press('Enter')
          if (format === 'openai') {
            await expect.poll(() => seen.length).toBe(2)
            await button('新对话').click()
            await expect(button('选择会话模型')).toContainText('本地演示')
            pause.resolve()
            await expect.poll(() => seen.length).toBe(3)
            await expect(page.locator('.answer')).toHaveCount(0)
            await page.locator('.conversation-row button').first().click()
          }
          await expect(page.locator('.answer:not(.streaming)').last()).toContainText('本机直连回答成功')
          expect(seen).toEqual(
            Array(3).fill({
              model: 'private-model',
              key: format === 'anthropic' ? 'local-only-key' : 'Bearer local-only-key',
              path:
                format === 'openai'
                  ? '/v1/chat/completions'
                  : format === 'openai-responses'
                    ? '/v1/responses'
                    : '/v1/messages',
            }),
          )
          const second = await browser.newPage()
          try {
            await second.goto(page.url())
            await expect(second.getByLabel('选择会话模型')).toContainText('本机模型不可用')
            const box = second.getByLabel('发送消息')
            await box.fill('换台电脑')
            await box.press('Enter')
            await expect(second.getByText(/此模型只在保存它的客户端可用/)).toBeVisible()
            await expect(box).toHaveValue('换台电脑')
            expect(seen).toHaveLength(3)
          } finally {
            await second.close()
          }
          await page.reload()
          await expect(button('选择会话模型')).toContainText('private-model')
          await button('选择会话模型').click()
          const selected = page.getByRole('group', { name: '可用模型' }).getByRole('button', { name: /本机专用入口/ })
          await expect(selected).toHaveAttribute('aria-pressed', 'true')
          await expect(page.locator('.protocol-info strong')).toHaveText(
            format === 'anthropic' ? 'Messages' : format === 'openai' ? 'Chat Completions' : 'Responses',
          )
          await expect(page.locator('.effort-grid input')).toHaveCount(1)
          await button('自定义…').click()
          await expect(page.locator('.effort-grid input[value=none]')).toHaveCount(format === 'anthropic' ? 0 : 1)
          await button('关闭模型选择').click()
          for (const secret of [host, 'local-only-key', 'private-model', '本机专用入口', 'never-forward-this'])
            expect(sent.join('\n')).not.toContain(secret)
          expect((await (await page.request.get(origin + '/api/models')).json()).revision).toBe(0)
          await openSettings(page, '模型')
          await button('发布 本机专用入口').click()
          await button('确认发布').click()
          await expect(page.getByRole('status')).toContainText('使用范围未改变')
          await expect(page.locator('.model-overview')).toContainText('本机直连')
          await expect(page.locator('.model-overview')).toContainText('aria-demo')
          await button('本机直连').click()
          await expect(button('本机使用 本机专用入口')).toBeDisabled()
          await button('服务端模型').click()
          await button('会话使用 本机专用入口').click()
          await expect(page.getByRole('dialog')).toContainText('private-model')
          await button('确认切换').click()
          await expect(button('选择会话模型')).toHaveText('private-model')
          expect(seen).toHaveLength(3)
          await input.fill('手动改用已发布入口')
          await input.press('Enter')
          await expect(page.locator('.answer:not(.streaming)').last()).toContainText('服务端入口回答成功')
          await button('选择会话模型').click()
          await page.getByRole('button', { name: /跟随助手默认/ }).click()
          await button('确认切换').click()
          await expect(button('选择会话模型')).toContainText('本地演示')
          expect(seen).toHaveLength(5)
        },
        { ARIA_ALLOWED_PRIVATE_ORIGINS: host },
      )
    } finally {
      pause.resolve()
      service.closeAllConnections()
      service.close()
    }
  })
}

test('本机测试拒绝跳转，编辑或删除后不能用旧选择发送，未发布的配置不会离开客户端', async ({ page }) => {
  const received: string[] = []
  const service = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization')
    res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, POST')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    received.push(req.url ?? '')
    res.writeHead(307, { Location: '/other' })
    res.end()
  })
  const host = 'http://127.0.0.1:' + (await listen(service))
  try {
    await run(async (origin) => {
      const sent: string[] = []
      page.on('request', (request) => {
        if (request.url().startsWith(origin + '/api/')) sent.push(request.postData() ?? '')
      })
      await page.goto(origin)
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await openSettings(page, '模型')
      await button('新增模型').click()
      await page.getByLabel('提供方名称').fill('我的直连')
      await page.getByLabel('API 根地址').fill(host + '/v1')
      await page.getByLabel('API Key', { exact: true }).fill('do-not-forward')
      await button('保存到本地').click()
      await button('本机测试 我的直连').click()
      await expect(page.getByRole('alert')).toContainText('CORS')
      expect(received).toEqual(['/v1/chat/completions'])
      await button('本机使用 我的直连').click()
      await button('选用模型').click()
      await expect(button('选择会话模型')).toContainText('本机 · gpt-4.1-mini')
      const input = page.getByLabel('发送消息')
      await input.fill('保留未发送内容')
      await openSettings(page, '模型')
      await button('编辑本机模型 我的直连').click()
      await page.getByLabel('默认模型', { exact: true }).fill('version-2-private')
      await button('保存到本地').click()
      await expect(page.locator('.model-overview')).toContainText('本机模型不可用')
      await button('本机使用 我的直连').click()
      await button('选用模型').click()
      await expect(button('选择会话模型')).toContainText('version-2-private')
      await openSettings(page, '模型')
      await button('删除本机模型 我的直连').click()
      await expect(page.getByRole('alertdialog')).toContainText('需要重新选择')
      await button('确认删除本机模型').click()
      await expect(page.locator('.model-overview')).toContainText('本机模型不可用')
      await button('返回对话').click()
      await input.press('Enter')
      await expect(page.getByText(/此模型只在保存它的客户端可用/)).toBeVisible()
      await expect(input).toHaveValue('保留未发送内容')
      await button('选择会话模型').click()
      await page.getByRole('button', { name: /跟随助手默认/ }).click()
      await button('选用模型').click()
      await expect(button('选择会话模型')).toContainText('本地演示')
      expect(received).toEqual(['/v1/chat/completions'])
      for (const secret of [host, 'do-not-forward', 'version-2-private', '我的直连', '保留未发送内容'])
        expect(sent.join('\n')).not.toContain(secret)
    })
  } finally {
    service.closeAllConnections()
    service.close()
  }
})

test('HTTP 内网地址可免发布测试和对话，明文提示可见，配置留在本机', async ({ page }) => {
  await run(async (origin) => {
    const calls: { url: string; key: string | undefined }[] = []
    const submitted: string[] = []
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const ips = ['http://192.168.10.25:8000', 'http://model.intranet.test:8080']
    for (const host of ips) {
      // Intercept inside the browser. No request should reach a real intranet model.
      await page.context().route(host + '/**', async (route) => {
        const req = route.request()
        const headers = {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers':
            'content-type, authorization, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
        }
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
        calls.push({ url: req.url(), key: req.headers().authorization ?? req.headers()['x-api-key'] })
        const body = req.postDataJSON()
        const intent = body.tools?.[0]?.function?.name === 'aria_intent'
        const fn = intent
          ? { name: 'aria_intent', arguments: '{"keywords":[],"relation":"new"}' }
          : { name: 'aria_finish', arguments: '{"text":"内网模型回答成功"}' }
        const json =
          host === ips[1]
            ? { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' }
            : {
                choices: [
                  body.tools
                    ? {
                        message: { tool_calls: [{ type: 'function', id: 'x', function: fn }] },
                        finish_reason: 'tool_calls',
                      }
                    : { message: { content: 'OK' }, finish_reason: 'stop' },
                ],
              }
        await route.fulfill({ headers, json })
      })
    }
    page.on('request', (r) => {
      if (r.url().startsWith(origin + '/')) submitted.push(r.postData() ?? '')
    })
    await page.goto(origin)
    await openSettings(page, '模型')
    for (const [index, host] of ips.entries()) {
      const name = '内网测试入口' + index
      await button('新增模型').click()
      await page.getByLabel('提供方名称').fill(name)
      if (index) await page.getByLabel('接口格式').selectOption('anthropic')
      await page.getByLabel('API 根地址').fill(host + '/v1')
      await expect(page.locator('.model-editor')).toContainText('HTTP 明文')
      if (!index) await page.getByLabel('API Key', { exact: true }).fill('test-local-only')
      await button('保存到本地').click()
      await expect(page.locator('.local-draft').filter({ hasText: name })).toContainText('HTTP 明文')
      await button('本机测试 ' + name).click()
      await expect(page.getByRole('status')).toContainText('本机直连正常')
    }
    await page.reload()
    await button('本机使用 内网测试入口0').click()
    await expect(page.getByRole('dialog')).toContainText('HTTP 明文')
    await button('选用模型').click()
    await expect(button('选择会话模型')).toContainText('本机 ·')
    await page.getByLabel('发送消息').fill('测试直连')
    await page.getByLabel('发送消息').press('Enter')
    await expect(page.locator('.answer').last()).toContainText('内网模型回答成功')
    const openai = { url: ips[0] + '/v1/chat/completions', key: 'Bearer test-local-only' }
    expect(calls).toEqual([openai, { url: ips[1] + '/v1/messages', key: undefined }, openai, openai])
    for (const secret of [...ips, 'test-local-only', '内网测试入口']) expect(submitted.join('\n')).not.toContain(secret)
    expect((await (await page.request.get(origin + '/api/models')).json()).revision).toBe(0)
  })
})

test('本机模型区分网关拒绝、异常响应和服务不可用，不展示原始响应', async ({ page }) => {
  await run(async (origin) => {
    const gateway = 'http://model.intranet.test:8080'
    const cases = [
      { status: 200, body: '{"error":{"message":"private-detail"}}', expected: '模型服务返回错误' },
      { status: 200, body: '<html>private-detail</html>', expected: '模型服务返回了网页' },
      { status: 200, body: '{"object":"response","output":[]}', expected: '请将接口格式改为 OpenAI Responses' },
      { status: 503, body: 'private-detail', expected: 'HTTP 503' },
      { status: 401, body: 'private-detail', expected: 'API Key' },
    ]
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    let calls = 0
    await page.context().route(gateway + '/coding/chat/completions', (route) => {
      const { status, body } = cases[calls++]!
      return route.fulfill({ status, body, headers: { 'Access-Control-Allow-Origin': origin } })
    })
    await page.goto(origin)
    await openSettings(page, '模型')
    await button('新增模型').click()
    await page.getByLabel('提供方名称').fill('测试网关')
    await page.getByLabel('API 根地址').fill(gateway + '/coding')
    await button('保存到本地').click()
    for (const { expected } of cases) {
      await button('本机测试 测试网关').click()
      await expect(page.getByRole('alert')).toContainText(expected)
      await expect(page.getByRole('alert')).not.toContainText('private-detail')
    }
    expect(calls).toBe(cases.length)
  })
})

test('编辑器只建议已识别的协议，应用完整地址保留自定义前缀并清空密钥', async ({ page }) => {
  await run(async (origin) => {
    await page.goto(origin)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await openSettings(page, '模型')
    await button('新增模型').click()
    const base = page.getByLabel('API 根地址')
    const format = page.getByLabel('接口格式')
    const key = page.getByLabel('API Key')
    const guide = page.locator('.protocol-guide')
    await expect(guide).toContainText('OpenAI · Chat Completions')
    await button('使用 Responses').click()
    await expect(format).toHaveValue('openai-responses')
    await base.fill('https://api.anthropic.com/v1')
    await expect(guide).toContainText('已识别 Anthropic')
    await button('使用 Messages').click()
    await expect(format).toHaveValue('anthropic')
    await base.fill('https://example.org/coding/v1')
    await expect(guide.locator('button')).toHaveCount(0)
    await base.fill('https://example.org/coding/v1/responses/')
    await key.fill('test-only')
    await expect(format).toHaveValue('anthropic')
    await button('使用 Responses · https://example.org/coding/v1').click()
    await expect(format).toHaveValue('openai-responses')
    await expect(base).toHaveValue('https://example.org/coding/v1')
    await expect(key).toHaveValue('')
    await format.selectOption('anthropic')
    await expect(base).toHaveValue('https://example.org/coding/v1')
    await expect(guide).toContainText('自动追加 /messages')
  })
})

test('同源试用 Responses 可以使用已保存密钥，不保存或发布修改', async ({ page }) => {
  await run(async (origin) => {
    const host = 'http://model.intranet.test:8080'
    let calls = 0
    await page.context().route(host + '/coding/v1/responses', async (route) => {
      calls++
      expect(route.request().headers().authorization).toBe('Bearer existing-local-key')
      expect(route.request().postDataJSON()).toMatchObject({
        input: [{ role: 'user', content: '请回复 OK' }],
        model: 'probe-model',
      })
      await route.fulfill({
        json: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] },
        headers: { 'Access-Control-Allow-Origin': origin },
      })
    })
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    await page.goto(origin)
    await openSettings(page, '模型')
    await click('新增模型')
    await page.getByLabel('提供方名称').fill('已保存模型')
    await page.getByLabel('API 根地址').fill(host + '/coding')
    await page.getByLabel('默认模型', { exact: true }).fill('probe-model')
    await page.getByLabel('API Key', { exact: true }).fill('existing-local-key')
    await click('保存到本地')
    await click('编辑本机模型 已保存模型')
    await page.getByLabel('接口格式').selectOption('openai-responses')
    await page.getByLabel('API 根地址').fill('http://different.intranet.test/coding/v1')
    await expect(page.getByRole('button', { name: '试用 Responses' })).toHaveCount(0)
    await page.getByLabel('API 根地址').fill(host + '/coding/v1')
    await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('')
    await click('试用 Responses')
    await expect(page.getByRole('status')).toContainText('本机直连正常，编辑未保存')
    await click('取消编辑')
    await click('编辑本机模型 已保存模型')
    await expect(page.getByLabel('接口格式')).toHaveValue('openai')
    await expect(page.getByLabel('API 根地址')).toHaveValue(host + '/coding')
    expect(calls).toBe(1)
    expect((await (await page.request.get(origin + '/api/models')).json()).revision).toBe(0)
  })
})

test('同一本机入口从服务商获取和手动添加模型，两段会话独立选择且共用密钥', async ({ page }) => {
  const requests: { path: string; key: string; model: string | null }[] = []
  const efforts: unknown[] = []
  let listStatus = 200
  const gateway = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS, POST')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    if (body) efforts.push(body.reasoning_effort)
    requests.push({
      path: req.method + ' ' + req.url,
      key: String(req.headers.authorization),
      model: body?.model ?? null,
    })
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET') {
      return res.writeHead(listStatus).end(
        JSON.stringify(
          listStatus === 200
            ? {
                data: [
                  { id: 'private-fast', reasoning: { supported_efforts: ['medium', 'low', 'low', 'bogus'] } },
                  { id: ' private-fast ' },
                  null,
                  { id: 1 },
                  { id: 'bad\nid' },
                  { id: '' },
                  { id: 'private-deep', capabilities: { reasoning: { supported: false } } },
                ],
              }
            : { error: 'provider-internal-detail' },
        ),
      )
    }
    const intent = body.tools[0].function.name === 'aria_intent'
    const fn = intent
      ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
      : { name: 'aria_finish', arguments: JSON.stringify({ text: '回答成功' }) }
    res.end(
      JSON.stringify({
        choices: [
          { message: { tool_calls: [{ type: 'function', id: 'x', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      }),
    )
  })
  const host = 'http://127.0.0.1:' + (await listen(gateway))
  try {
    await run(async (origin) => {
      const sent: string[] = []
      page.on('request', (req) => {
        if (req.url().startsWith(origin + '/'))
          sent.push([req.url(), req.postData(), JSON.stringify(req.headers())].join(' '))
      })
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const field = (name: string) => page.getByLabel(name, { exact: true })
      const picker = button('选择会话模型')
      const results = page.getByRole('group', { name: '可用模型' })
      const option = (name: string) => results.locator('[data-model="' + name + '"]')
      const send = async (text: string, count: number) => {
        await expect(page.getByRole('dialog', { name: '选择会话模型' })).toHaveCount(0)
        await expect(field('发送消息')).toBeEditable()
        await field('发送消息').fill(text)
        await field('发送消息').press('Enter')
        await expect(page.locator('.answer:not(.streaming)')).toHaveCount(count)
      }
      await page.goto(origin)
      await openSettings(page, '模型')
      await button('新增模型').click()
      await field('提供方名称').fill('共享入口')
      await field('API 根地址').fill(host + '/coding/v1/')
      await field('默认模型').fill('private-base')
      await field('API Key').fill('private-test-key')
      await page.locator('.model-advanced summary').click()
      const effort = field('Model reasoning effort')
      await expect(effort.locator('option')).toHaveText(['默认', '自定义…'])
      await effort.selectOption('custom')
      await effort.selectOption('high')
      expect(requests).toEqual([])
      await button('获取模型').click()
      await expect(field('管理可用模型').locator('option')).toHaveCount(3)
      await button('保存到本地').click()
      await button('本机使用 共享入口').click()
      await expect(option('private-base')).toHaveAttribute('aria-pressed', 'true')
      await expect(button('获取模型')).toHaveCount(0)
      expect(requests).toEqual([{ path: 'GET /coding/v1/models', key: 'Bearer private-test-key', model: null }])
      await option('private-fast').click()
      await button('选用模型').click()
      await expect(picker).toContainText('private-fast')
      const temporary = field('Chat reasoning effort')
      await picker.click()
      await expect(temporary.locator('input:checked')).toHaveValue('')
      await expect(temporary.locator('label:has(input:checked)')).toHaveText('默认')
      expect(
        await temporary.locator('input').evaluateAll((inputs) => inputs.map((e) => e.getAttribute('value'))),
      ).toEqual(['', 'low', 'medium'])
      await temporary.locator('input[value=low]').check()
      await button('选用模型').click()
      await send('第一段对话', 1)
      await picker.click()
      await expect(temporary.locator('input:checked')).toHaveValue('low')
      await page.setViewportSize({ width: 320, height: 620 })
      await expect(temporary).toBeInViewport()
      await button('关闭模型选择').click()
      await expect(button('发送')).toBeInViewport()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
      await page.setViewportSize({ width: 1280, height: 900 })
      if (await button('展开侧栏').isVisible()) await button('展开侧栏').click()
      expect(efforts).toEqual(['low', 'low'])
      const first = page.url()
      await button('新对话').click()
      await openSettings(page, '模型')
      await button('编辑本机模型 共享入口').click()
      await page.locator('.model-advanced summary').click()
      listStatus = 403
      await button('获取模型').click()
      await expect(page.locator('.model-catalog')).toContainText('403')
      await expect(page.locator('.model-catalog')).not.toContainText('provider-internal-detail')
      await expect(field('管理可用模型').locator('option')).toHaveCount(3)
      await button('手动添加').click()
      await field('手动输入模型名').fill(' private-custom ')
      await button('添加模型').click()
      await expect(field('管理可用模型')).toHaveValue('private-custom')
      await button('保存到本地').click()
      await button('本机使用 共享入口').click()
      await option('private-custom').click()
      await expect(option('private-custom')).toHaveAttribute('aria-pressed', 'true')
      await button('选用模型').click()
      await expect(picker).toContainText('private-custom')
      await picker.click()
      await expect(temporary.locator('input:checked')).toHaveValue('')
      await button('关闭模型选择').click()
      await send('第二段对话', 1)
      expect(efforts.slice(2)).toEqual([undefined, undefined])
      const second = page.url()
      await page.goto(first)
      await expect(picker).toContainText('private-fast')
      await picker.click()
      await expect(option('private-fast')).toHaveAttribute('aria-pressed', 'true')
      await field('搜索模型').fill('DEEP')
      await expect(results.locator('[data-model]')).toHaveCount(1)
      await field('搜索模型').press('ArrowDown')
      await expect(results.locator('[data-model]')).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(temporary).toHaveCount(0)
      await button('确认切换').click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(picker).toContainText('private-deep')
      await send('第一段继续', 2)
      await page.goto(second)
      await expect(picker).toContainText('private-custom')
      await send('第二段继续', 2)
      expect(requests.filter((r) => r.model).map((r) => r.model)).toEqual(
        ['private-fast', 'private-custom', 'private-deep', 'private-custom'].flatMap((model) => [model, model]),
      )
      await field('发送消息').fill('已有对话的草稿')
      await picker.click()
      await button('设为新对话默认 private-fast').click()
      await expect(picker).toContainText('private-custom')
      await expect(field('发送消息')).toHaveValue('已有对话的草稿')
      expect(page.url()).toBe(second)
      await button('新对话').click()
      await expect(picker).toContainText('private-fast')
      await page.reload()
      await expect(picker).toContainText('private-fast')
      expect(await (await page.request.get(origin + '/api/conversations')).json()).toHaveLength(2)
      await page.goto(origin + '/?assistant=life')
      await expect(picker).toContainText('本地演示')
      await page.goto(origin)
      await expect(picker).toContainText('private-fast')
      await picker.click()
      await temporary.locator('input[value=medium]').check()
      await button('选用模型').click()
      await send('默认模型首条消息', 1)
      await picker.click()
      await expect(temporary.locator('input:checked')).toHaveValue('medium')
      await button('关闭模型选择').click()
      expect(efforts.slice(8)).toEqual(['medium', 'medium'])
      expect(
        requests
          .filter((r) => r.model)
          .slice(8)
          .map((r) => r.model),
      ).toEqual(['private-fast', 'private-fast'])
      expect(requests.every((r) => r.key === 'Bearer private-test-key')).toBe(true)
      for (const value of [host, 'private-', '共享入口']) expect(sent.join('\n')).not.toContain(value)
      await openSettings(page, '模型')
      await expect(page.locator('.local-draft')).toContainText('当前会话')
      await button('删除本机模型 共享入口').click()
      await expect(page.getByRole('alertdialog')).toContainText('需要重新选择')
      await button('确认删除本机模型').click()
      await expect(page.locator('.model-overview')).toContainText('本机模型不可用')
      await page.goto(origin)
      await expect(picker).toContainText('默认模型不可用')
      await field('发送消息').fill('不应自动改用其他模型')
      await expect(button('发送')).toBeDisabled()
      await picker.click()
      await button('清除默认模型').click()
      await expect(picker).toContainText('本地演示')
      await expect(field('发送消息')).toHaveValue('不应自动改用其他模型')
      expect(await (await page.request.get(origin + '/api/conversations')).json()).toHaveLength(3)
    })
  } finally {
    gateway.closeAllConnections()
    gateway.close()
  }
})

test('编辑入口时可选择默认模型，发布不含候选，移除只使对应会话失效', async ({ page }) => {
  const gateway = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'authorization')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (req.url !== '/v1/models' || req.method !== 'GET' || req.headers.authorization !== 'Bearer shared-key')
      return res.writeHead(401).end()
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        data: [
          { id: 'catalog-a', supported_reasoning_efforts: ['high'], private_note: 'never-publish-me' },
          { id: 'catalog-b', supported_reasoning_efforts: ['low', 'medium'] },
        ],
      }),
    )
  })
  const host = 'http://127.0.0.1:' + (await listen(gateway))
  try {
    await run(
      async (origin) => {
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const field = (name: string) => page.getByLabel(name, { exact: true })
        const catalog = field('管理可用模型')
        const picker = button('选择会话模型')
        const published: string[] = []
        page.on('request', (r) => {
          if (r.url() === origin + '/api/models' && r.method() === 'POST') published.push(r.postData() ?? '')
        })
        await page.goto(origin)
        await openSettings(page, '模型')
        await button('新增模型').click()
        await field('提供方名称').fill('GPT')
        await field('API 根地址').fill(host + '/v1')
        await field('默认模型').fill('catalog-original')
        await page.locator('.model-advanced summary').click()
        await field('API Key').fill('shared-key')
        await button('获取模型').click()
        await expect(catalog.locator('option')).toHaveCount(3)
        const primary = field('默认模型')
        await primary.fill('LOG-B')
        await expect(page.getByRole('listbox', { name: '默认模型候选' }).getByRole('option')).toHaveCount(1)
        await primary.press('Escape')
        await expect(primary).toHaveValue('catalog-original')
        await primary.fill('LOG-B')
        await primary.press('ArrowDown')
        await primary.press('Enter')
        await expect(primary).toHaveValue('catalog-b')
        await expect(catalog.locator('option')).toHaveCount(3)
        await button('展开默认模型列表').click()
        await page
          .getByRole('listbox', { name: '默认模型候选' })
          .getByRole('option', { name: 'catalog-original' })
          .click()
        await expect(primary).toHaveValue('catalog-original')
        await catalog.selectOption('catalog-b')
        await field('Model reasoning effort').selectOption('low')
        await catalog.selectOption('catalog-a')
        await field('Model reasoning effort').selectOption('high')
        await button('设为默认模型').click()
        await expect(field('默认模型')).toHaveValue('catalog-a')
        await button('手动添加').click()
        await field('手动输入模型名').fill('catalog-manual')
        await field('手动输入模型名').press('Enter')
        await expect(catalog).toHaveValue('catalog-manual')
        await button('保存到本地').click()
        await button('本机使用 GPT').click()
        await page.locator('[data-model="catalog-b"]').click()
        await button('选用模型').click()
        await expect(picker).toContainText('catalog-b')
        await picker.click()
        const chatEffort = field('Chat reasoning effort')
        await expect(chatEffort.locator('label:has(input:checked)')).toHaveText('默认 · 低')
        await expect(chatEffort.locator('input[value=high]')).toHaveCount(0)
        await page.setViewportSize({ width: 320, height: 620 })
        await expect(chatEffort).toBeInViewport()
        await button('关闭模型选择').click()
        await expect(button('发送')).toBeInViewport()
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
        await page.setViewportSize({ width: 1280, height: 900 })
        if (await button('展开侧栏').isVisible()) await button('展开侧栏').click()
        // Bind only on first send. A failed upstream still records the original model.
        const bind = async () => {
          await field('发送消息').fill('记录模型')
          await button('发送').click()
          await expect(page).toHaveURL(/chat=/)
          await expect(page.locator('.user').first()).toBeVisible()
          await expect(button('停止')).toHaveCount(0)
        }
        await bind()
        const first = page.url()
        await openSettings(page, '模型')
        await button('发布 GPT').click()
        await expect(page.getByRole('alertdialog')).toContainText('catalog-a')
        await button('确认发布').click()
        await expect(button('会话使用 GPT')).toBeVisible()
        expect(published).toHaveLength(1)
        expect(published[0]).not.toMatch(/catalog-(manual|original|b)|binding|models/)
        expect(published[0]).toContain('"reasoningEffort":"high"')
        expect(JSON.parse(published[0]!).profile.reasoning).toEqual({ provider: { levels: ['high'] } })
        expect(published[0]).not.toContain('never-publish-me')
        await button('返回对话').click()
        await expect(picker).toContainText('catalog-b')
        await page.locator('button.new').click()
        await picker.click()
        await field('搜索模型').fill('catalog-manual')
        await expect(page.locator('[data-model="catalog-manual"]')).toBeVisible()
        await field('搜索模型').press('Enter')
        await button('选用模型').click()
        await expect(picker).toContainText('catalog-manual')
        await picker.click()
        await expect(chatEffort.locator('label:has(input:checked)')).toHaveText('默认')
        await button('关闭模型选择').click()
        await bind()
        await openSettings(page, '模型')
        await button('编辑本机模型 GPT').click()
        await page.locator('.model-advanced summary').click()
        await expect(field('API Key')).toHaveValue('')
        await button('获取模型').click()
        await expect(page.locator('.model-catalog [role=status]')).toContainText('新增 0')
        await expect(field('Model reasoning effort')).toHaveValue('high')
        await catalog.selectOption('catalog-b')
        await expect(field('Model reasoning effort')).toHaveValue('low')
        await button('移除所选模型').click()
        await button('保存到本地').click()
        await expect(page.locator('.local-draft')).toContainText('已发布')
        await button('返回对话').click()
        await expect(picker).toContainText('catalog-manual')
        await page.reload()
        await expect(picker).toContainText('catalog-manual')
        await page.goto(first)
        await expect(picker).toContainText('本机模型不可用')
        expect(published).toHaveLength(1)
      },
      { ARIA_ALLOWED_PRIVATE_ORIGINS: host },
    )
  } finally {
    gateway.closeAllConnections()
    gateway.close()
  }
})

test('独立仓库验签，Web 安装、按助手启用和离线运行，模板仅导入浏览器', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-registry-e2e-'))
  const registry = spawn(process.execPath, ['apps/registry/dist/main.js'], {
    env: {
      PATH: process.env.PATH,
      ARIA_REGISTRY_PORT: '0',
      ARIA_REGISTRY_DATA_DIR: dir,
      ARIA_REGISTRY_WRITE_TOKEN: 'test-only',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const shutdown = async () => {
    if (registry.exitCode === null && registry.signalCode === null) {
      const exit = once(registry, 'exit')
      registry.kill('SIGTERM')
      await exit
    }
  }
  try {
    const lines = createInterface({ input: registry.stdout })[Symbol.asyncIterator]()
    const source = String((await lines.next()).value).split(' ')[1]!
    const key = String((await lines.next()).value).split(' ')[1]!
    const publish = async (ref: string, data: unknown) => {
      const r = await fetch(source + '/v1/packages/' + ref + '/1.0.0', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-only' },
        body: JSON.stringify(data),
      })
      expect(r.status).toBe(201)
    }
    await publish('model-template/work', {
      schemaVersion: 1,
      id: 'work',
      version: '1.0.0',
      name: '工作模型模板',
      format: 'openai',
      candidates: [
        { name: 'test-a', contextWindow: 8192, maxOutputTokens: 1024 },
        { name: 'test-b', contextWindow: 4096, maxOutputTokens: 512 },
      ],
    })
    await publish('plugin/minutes', {
      files: [
        {
          path: 'manifest.yaml',
          text: 'schemaVersion: 1\nid: minutes\nversion: "1.0.0"\nskills:\n  - id: minutes.record\n    name: 会议纪要\n    description: 整理会议纪要\n    instructions: skills/record.md\n    keywords: [会议纪要]',
        },
        { path: 'skills/record.md', text: '整理会议纪要' },
      ],
    })
    await run(
      async (origin) => {
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await page.goto(origin)
        await openSettings(page, '插件')
        await expect(button('已安装插件')).toHaveAttribute('aria-current', 'page')
        await expect(page.getByLabel('资源中心地址')).toHaveCount(0)
        await button('资源中心').click()
        await expect(page).toHaveURL(/page=plugins&tab=resources/)
        await page.reload()
        await page.getByLabel('资源中心地址').fill(source)
        await button('已安装插件').click()
        await button('资源中心').click()
        await expect(page.getByLabel('资源中心地址')).toHaveValue(source)
        await page.getByLabel('Ed25519 签名公钥').fill('wrong')
        await button('验证并连接').click()
        await expect(page.getByText(/目录签名或公钥不匹配/)).toBeVisible()
        await page.getByLabel('Ed25519 签名公钥').fill(key)
        await button('验证并连接').click()
        await button('安装技能').click()
        await button('启用此版').click()
        await expect(button('停用')).toBeVisible()
        await button('已安装插件').click()
        const installed = page.getByRole('region', { name: '已安装扩展' })
        await expect(installed).toContainText('会议纪要')
        await expect(installed).toContainText('已启用')
        await button('资源中心').click()
        await button('导入模板').click()
        await expect(page.getByText(/已创建「工作模型模板」/)).toBeVisible()
        await button('打开模型设置').click()
        await expect(page.getByText(/模板 · work 1.0.0/)).toBeVisible()
        const models = await (await page.request.get(origin + '/api/models')).json()
        expect(JSON.stringify(models)).not.toContain('工作模型模板')
        await shutdown()
        await page.goto(origin + '/?assistant=life&page=library')
        await expect(button('资源中心')).toHaveAttribute('aria-current', 'page')
        await expect(button('启用此版')).toBeVisible()
        await button('已安装插件').click()
        await expect(installed).toContainText('未启用')
        await expect(page).toHaveURL(origin + '/?assistant=life&page=plugins')
        await page.goto(origin + '/?page=library')
        await button('检查更新').click()
        await expect(page.getByText(/无法连接资源中心/)).toBeVisible()
        await expect(button('停用')).toBeVisible()
        await button('断开连接').click()
        await expect(page.getByLabel('资源中心地址')).toHaveValue('')
        await button('已安装插件').click()
        await installed.getByRole('button', { name: '停用' }).click()
        await installed.getByRole('button', { name: '启用此版' }).click()
        await expect(installed).toContainText('已启用')
        await button('返回对话').click()
        await expect(page).toHaveURL(origin + '/')
        const input = page.getByLabel('发送消息')
        await input.fill('请整理会议纪要')
        await input.press('Enter')
        await expect(page.getByText(/会议纪要/).nth(1)).toBeVisible()
      },
      { ARIA_REGISTRY_ORIGINS: source },
    )
  } finally {
    await shutdown()
    await rm(dir, { recursive: true, force: true })
  }
})

test('暂停任务时能设置新对话默认值，旧对话不变且模型接收方变更后停止发送', async ({ page }) => {
  await run(async (origin) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const input = page.getByLabel('发送消息')
    await page.goto(origin)
    await input.fill('润色邮件')
    await input.press('Enter')
    await expect(page.locator('.task-hint')).toContainText('等待补充')
    const waiting = page.url()
    await input.fill('待补充的草稿')
    await button('选择会话模型').click()
    await button('设为新对话默认 aria-demo').click()
    await expect(input).toHaveValue('待补充的草稿')
    expect(page.url()).toBe(waiting)
    const id = new URL(waiting).searchParams.get('chat')
    expect(await (await page.request.get(origin + '/api/conversations/' + id)).json()).toMatchObject({
      conversationModel: { id: null },
      task: { status: 'waiting_input' },
    })
    await page.route('**/api/models', async (route) => {
      const response = await route.fetch()
      const panel = await response.json()
      panel.profiles[0].modelRouteId = 'changed-recipient'
      await route.fulfill({ response, json: panel })
    })
    await button('新对话').click()
    await expect(button('选择会话模型')).toContainText('默认模型不可用')
    await input.fill('保留新草稿')
    await expect(button('发送')).toBeDisabled()
    await openSettings(page, '模型')
    await expect(button('设置新对话默认模型')).toContainText('默认模型不可用')
    await button('设置新对话默认模型').click()
    await button('清除默认模型').click()
    await expect(button('设置新对话默认模型')).toContainText('跟随助手默认')
    await button('返回对话').click()
    await expect(button('选择会话模型')).toContainText('本地演示')
    await expect(input).toHaveValue('保留新草稿')
    expect(await (await page.request.get(origin + '/api/conversations')).json()).toHaveLength(1)
  })
})

test('空部署无隐式模型，回车保留草稿且不会创建对话', async ({ page }) => {
  await run(
    async (origin) => {
      await page.goto(origin)
      const input = page.getByLabel('发送消息')
      await expect(page.getByLabel('选择会话模型')).toContainText('选择模型')
      await input.fill('保留这条草稿')
      await input.press('Enter')
      await expect(input).toHaveValue('保留这条草稿')
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
      expect(await (await page.request.get(origin + '/api/conversations')).json()).toEqual([])
      await page.getByLabel('选择会话模型').click()
      await expect(page.locator('.picker-list')).toContainText('尚无可用模型')
      await expect(page.locator('.picker-list button')).toHaveCount(0)
      await page.getByRole('button', { name: '关闭模型选择' }).click()
      await openSettings(page, '模型')
      await expect(page.getByRole('button', { name: '新增模型' })).toBeVisible()
      await page.getByRole('button', { name: '返回对话' }).click()
      await expect(input).toHaveValue('保留这条草稿')
    },
    { ARIA_MODEL_MODE: 'unconfigured' },
  )
})

test('Web 导入 Codex 技能包，确认启用后从 $ 菜单调用并选读参考资料', async ({ page }) => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { execFileSync } = await import('node:child_process')
  const root = await mkdtemp(join(tmpdir(), 'aria-codex-web-'))
  try {
    const dir = join(root, 'verse')
    for (const sub of ['references', 'scripts', 'agents']) await mkdir(join(dir, sub), { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: verse\ndescription: 校验古诗格律\n---\n选读 references/rule.md')
    await writeFile(join(dir, 'references/rule.md'), '平仄测试材料')
    await writeFile(join(dir, 'scripts/tool.py'), 'SCRIPT_MUST_NOT_UPLOAD')
    await writeFile(join(dir, 'agents/openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
    execFileSync('zip', ['-qr', 'verse.zip', 'verse'], { cwd: root })
    await run(async (origin) => {
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const uploads: string[] = []
      page.on('request', (req) => {
        if (req.url().includes('library/codex/preview')) uploads.push(req.postData() ?? '')
      })
      await page.goto(origin + '/?page=plugins')
      await page.getByLabel('选择技能包').setInputFiles(join(root, 'verse.zip'))
      const preview = page.getByRole('region', { name: '预览 Codex 技能' })
      await expect(preview).toContainText('仅显式调用')
      await expect(preview).toContainText('脚本依赖')
      await expect(preview).toContainText('选读 references/rule.md')
      await preview.getByText('取消', { exact: true }).click()
      await expect(button('启用此版')).toHaveCount(0)
      await page.locator('input[webkitdirectory]').setInputFiles(dir)
      await preview.getByText('确认安装').click()
      await button('启用此版').click()
      await expect(button('停用')).toBeVisible()
      expect(uploads).toHaveLength(2)
      for (const upload of uploads) {
        expect(upload).toContain('scripts/tool.py')
        expect(upload).not.toContain('SCRIPT_MUST_NOT_UPLOAD')
      }
      await button('返回对话').click()
      const field = page.getByLabel('发送消息')
      await field.fill('$')
      await page.getByRole('button', { name: /\$verse/ }).click()
      await expect(field).toHaveValue('$verse ')
      await field.fill('$verse 阅读 references/rule.md')
      await field.press('Enter')
      await expect(page.getByText(/平仄测试材料/).first()).toBeVisible()
      await page.goto(origin + '/?assistant=life')
      await field.fill('$')
      await expect(page.getByText(/没有匹配的技能/)).toBeVisible()
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Web 多技能目录、多个 ZIP、仅启用选中项，逐次确认后隔离执行 JavaScript', async ({ page }) => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { execFileSync } = await import('node:child_process')
  const root = await mkdtemp(join(tmpdir(), 'aria-batch-web-'))
  try {
    for (const name of ['one', 'two', 'broken']) {
      const dir = join(root, 'skills', name)
      await mkdir(join(dir, 'scripts'), { recursive: true })
      await writeFile(
        join(dir, 'SKILL.md'),
        name === 'broken' ? 'bad' : '---\nname: ' + name + '\ndescription: 示例\n---\n按需运行 scripts/demo.js',
      )
      await writeFile(join(dir, 'scripts/demo.js'), 'console.log("sandbox-' + name + '",stdin,typeof process)')
      execFileSync('zip', ['-qr', name + '.zip', 'skills/' + name], { cwd: root })
    }
    await run(async (origin) => {
      await page.setViewportSize({ width: 375, height: 780 })
      await page.goto(origin + '/?page=plugins')
      const preview = page.getByRole('region', { name: '预览 Codex 技能' })
      await page.locator('input[webkitdirectory]').setInputFiles(join(root, 'skills'))
      await expect(preview.getByRole('checkbox')).toHaveCount(3)
      await expect(page.getByRole('alert')).toContainText('broken')
      await expect(preview.getByLabel(/同时为工作助手启用/)).not.toBeChecked()
      await preview.getByText('取消', { exact: true }).click()
      await page.getByLabel('选择技能包').setInputFiles(['one', 'two'].map((n) => join(root, n + '.zip')))
      await expect(preview.getByRole('checkbox')).toHaveCount(3)
      await preview.getByLabel(/\$two/).uncheck()
      await preview.getByLabel(/同时为工作助手启用/).check()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await preview.getByText('确认安装').click()
      await expect(page.getByRole('button', { name: '停用', exact: true })).toHaveCount(1)
      expect((await (await page.request.get(origin + '/api/library')).json()).installed).toHaveLength(1)
      await page.getByRole('button', { name: '返回对话', exact: true }).click()
      const field = page.getByLabel('发送消息')
      await field.fill('$one 运行 scripts/demo.js 你好')
      await field.press('Enter')
      const card = page.locator('.approval')
      await expect(card).toContainText('console.log("sandbox-one"')
      await expect(card).toContainText('"stdin": "你好"')
      await expect(card.getByRole('button')).toHaveCount(2)
      await card.getByText('确认运行').click()
      await expect(page.getByText(/sandbox-one 你好 undefined/).first()).toBeVisible()
      await field.fill('$one 运行 scripts/demo.js 第二次')
      await field.press('Enter')
      await expect(card).toContainText('第二次')
      await card.getByText('拒绝').click()
      await expect(card).toHaveCount(0)
      await expect(page.getByText(/sandbox-one 第二次 undefined/)).toHaveCount(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('统一选择器在刷新后保留收藏和隐藏，按提供方搜索恢复隐藏项且不创建对话', async ({ page }) => {
  await run(async (origin) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin)
    await button('选择会话模型').click()
    const row = page.locator('.picker-row').filter({ has: page.locator('[data-model="aria-demo"]') })
    await row.getByRole('button', { name: '收藏', exact: true }).click({ timeout: 3000 })
    await row.getByRole('button', { name: '隐藏', exact: true }).click()
    await expect(row).toHaveCount(0)
    await page.reload()
    await button('选择会话模型').click()
    await button('显示隐藏').click()
    await expect(row).toHaveCount(1)
    await button('收起隐藏').click()
    await page.getByLabel('搜索模型').fill('服务端')
    await row.getByRole('button', { name: '取消隐藏' }).click()
    await expect(row.getByRole('button', { name: '取消收藏' })).toBeVisible()
    await page.getByLabel('搜索模型').fill('none-matching')
    await expect(page.getByText('没有匹配的模型')).toBeVisible()
    expect(await (await page.request.get(origin + '/api/conversations')).json()).toEqual([])
  })
})

test('服务端默认重绑会复核接收方，配置再次变更时不保存或发送', async ({ page }) => {
  await run(async (origin) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin)
    await button('选择会话模型').click()
    await button('设为新对话默认 aria-demo').click()
    let routeId = 'updated'
    await page.route('**/api/models', async (route) => {
      const response = await route.fetch()
      const panel = await response.json()
      panel.profiles[0].modelRouteId = routeId
      await route.fulfill({ response, json: panel })
    })
    await page.reload()
    await button('重新绑定默认模型').click()
    await expect(page.locator('.default-problem')).toContainText('aria-demo')
    routeId = 'updated-again'
    await button('重新绑定').click()
    await expect(page.locator('.picker-notices')).toContainText('服务端配置已变化')
    await page.keyboard.press('Escape')
    await button('重新绑定默认模型').click()
    await button('重新绑定').click()
    await expect(button('选择会话模型')).toContainText('本地演示')
    await page.reload()
    await expect(button('选择会话模型')).toContainText('本地演示')
    expect(await (await page.request.get(origin + '/api/conversations')).json()).toHaveLength(0)
  })
})

test('插件市场通过签名发布、按助手自动更新和离线回退', async ({ page }) => {
  const modulePath = '../apps/registry/dist/service.js'
  const { createRegistry } = await import(modulePath)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { readFile, writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'aria-market-'))
  const { app, publicKey } = await createRegistry(join(dir, 'registry'), 'test-only')
  try {
    const source = await app.listen({ port: 0, host: '127.0.0.1' })
    const cli = (...args: string[]) =>
      promisify(execFile)(process.execPath, ['apps/registry/dist/plugin.js', ...args], {
        env: {
          PATH: process.env.PATH,
          ARIA_REGISTRY_URL: source,
          ARIA_REGISTRY_PUBLIC_KEY: publicKey,
          ARIA_REGISTRY_WRITE_TOKEN: 'test-only',
        },
      })
    const folder = join(dir, 'notes')
    await cli('init', folder)
    const publish = async (version: string) => {
      const manifest = join(folder, 'manifest.yaml')
      await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('1.0.0', version))
      const file = join(dir, version + '.json')
      await cli('pack', folder, file)
      await cli('publish', file)
    }
    await publish('1.0.0')
    await run(
      async (origin) => {
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await page.goto(origin + '/?page=plugins&tab=resources')
        await page.getByLabel('资源中心地址').fill(source)
        await page.getByLabel('Ed25519 签名公钥').fill(publicKey)
        await button('验证并连接').click()
        const input = page.getByLabel('搜索资源')
        await input.fill('nothing')
        await expect(page.getByText('没有符合条件的资源。')).toBeVisible()
        await input.fill('NOTES')
        await button('安装技能').click()
        await button('启用此版').click()
        const automatic = page.getByRole('checkbox', { name: /自动更新已启用/ })
        await expect(automatic).not.toBeChecked()
        await automatic.click()
        await expect(automatic).toBeChecked()
        await button('已安装插件').click()
        await publish('1.1.0')
        await button('资源中心').click()
        await expect(page.getByText('已自动更新 notes 1.1.0')).toBeVisible()
        await page.setViewportSize({ width: 375, height: 810 })
        await expect(button('回退至 1.0.0')).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        await app.close()
        await button('回退至 1.0.0').click()
        await expect(page.getByText('已暂停自动升级')).toBeVisible()
        await page.getByLabel('资源筛选').selectOption('updates')
        await expect(button('升级并启用')).toBeVisible()
        await expect(button('停用')).toHaveCount(0)
        await page.reload()
        await expect(page.getByText('已暂停自动升级')).toBeVisible()
        await expect(automatic).toBeChecked()
        await button('升级并启用').click()
        await expect(button('回退至 1.0.0')).toBeVisible()
        await expect(page.getByText('已暂停自动升级')).toHaveCount(0)
        await expect(page.getByRole('alert')).toHaveCount(0)
      },
      { ARIA_REGISTRY_ORIGINS: source },
    )
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Web · 任务只展示会话，Mermaid 通过浏览器导出', async ({ page }) => {
  await run(async (origin) => {
    const desktopRequests: string[] = []
    page.on('request', (r) => {
      if (/\/api\/(workflows|runs|shell\/jobs)/.test(r.url())) desktopRequests.push(r.url())
    })
    const content = '~~~mermaid\nflowchart LR\n A[提案] --> B[审批]\n~~~'
    await page.route('**/api/conversations', (route) =>
      route.fulfill({
        json: [
          { conversationId: 'diagram', title: '采购申请', latestTask: 'completed' },
          { conversationId: 'running', title: '核对发票', latestTask: 'running' },
        ],
      }),
    )
    await page.route('**/api/conversations/diagram', (route) =>
      route.fulfill({
        json: {
          messages: [{ seq: 1, role: 'assistant', content, time: new Date().toISOString() }],
          events: [{ seq: 1, type: 'message.created', data: { role: 'assistant', messageSeq: 1 } }],
          task: null,
          lastEventSeq: 1,
        },
      }),
    )
    await page.route('**/api/conversations/diagram/*', (route) =>
      route.request().url().includes('events?') ? route.fulfill({ status: 204 }) : route.fulfill({ json: [] }),
    )
    await page.goto(origin + '/?chat=diagram')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await expect(page.locator('.diagram-preview img')).toBeVisible()
    const download = page.waitForEvent('download')
    await button('导出 SVG').click()
    const file = await download
    expect(file.suggestedFilename()).toBe('Aria-Mermaid.svg')
    expect(await file.failure()).toBeNull()
    await button('任务').click()
    const panel = page.getByRole('dialog', { name: '任务中心' })
    await expect(panel.locator('.task-link')).toHaveCount(2)
    await button('运行中').click()
    await expect(panel.locator('.task-link')).toHaveCount(1)
    await expect(panel.locator('.task-link')).toContainText('核对发票')
    await expect(panel.getByText('项目记忆')).toHaveCount(0)
    await button('新建任务').click()
    await expect(panel).toBeHidden()
    await expect(page).toHaveURL(origin + '/')
    expect(desktopRequests).toEqual([])
  })
})
