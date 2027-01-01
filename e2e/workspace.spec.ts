import { openTaskSettings } from './settings.js'
import { expect, test } from '@playwright/test'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import type { WorkspaceRequest } from '../packages/contracts/index.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { localHost } from './local-host.js'

test('Mac 设置概览与侧栏共用分类，切换时保留导航和对话，旧账号链接仍有效', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'usage/today') return 125
    if (url === 'desktop/settings/overview')
      return { phase: 'online', version: '0.2.28', folderCount: 2, boundCount: 1 }
    if (url === 'desktop/settings/models') return { modelOrigins: [] }
  })
  try {
    await page.addInitScript(() => Object.assign(window, { __ARIA_DESKTOP__: true }))
    await page.setViewportSize({ width: 1080, height: 760 })
    await page.goto('http://localhost/?assistant=life')
    const draft = page.getByLabel('发送消息')
    await draft.fill('切换后保留')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const nav = page.getByRole('navigation', { name: '设置', exact: true })
    const title = page.getByRole('heading', { level: 1 })
    const home = page.locator('.settings-home')
    const names = ['模型', '目录与权限', '账号与服务器', '设备与连接', '插件', '个人记忆', '用量', '关于 Aria']
    await expect(nav.getByRole('link')).toHaveText(['设置概览', ...names])
    await expect(home.locator('strong')).toHaveText(names)
    await expect(home.getByRole('heading')).toHaveText(['本机工作区', '生活助手', '应用'])
    await expect(home).toContainText('2 个目录 · 1 个已绑定')
    await expect(home).toContainText('今天 125 次直连请求')
    await expect(home.getByRole('button')).toHaveCount(names.length)
    await expect(home).toContainText('在线 · 策略已同步')
    await expect(home).toContainText('版本 0.2.28')
    expect(host.calls.filter((c) => c.url.startsWith('desktop/settings/')).map((c) => c.url)).toEqual([
      'desktop/settings/overview',
    ])
    expect(host.calls.filter((c) => ['usage/ledger', 'library', 'drafts'].includes(c.url))).toHaveLength(0)
    const original = await nav.elementHandle()
    await home.getByRole('button', { name: /^模型/ }).click()
    await expect(title).toHaveText('模型')
    await expect(page.getByRole('button', { name: '新增模型' })).toBeVisible()
    await expect(page.locator('.management-tabs, .model-tabs')).toHaveCount(0)
    await nav.getByText('账号与服务器').click()
    await expect(page).toHaveURL(/assistant=life&page=workspace/)
    await page.getByLabel('用户名').fill('test')
    await page.getByLabel('密码', { exact: true }).fill('fixture')
    await page.goBack()
    await expect(nav.locator('[aria-current]')).toHaveText('模型')
    await page.goForward()
    await expect(nav.locator('[aria-current]')).toHaveText('账号与服务器')
    await expect(page.getByLabel('用户名')).toHaveValue('test')
    await expect(page.getByLabel('密码', { exact: true })).toHaveValue('')
    await nav.getByText('设置概览').click()
    await home.getByRole('button', { name: /^插件/ }).click()
    await page.getByRole('button', { name: 'MCP', exact: true }).click()
    await expect(page).toHaveURL(/page=plugins&tab=mcp/)
    await expect(nav.locator('[aria-current]')).toHaveText('插件')
    expect(await original?.evaluate((node) => node.isConnected)).toBe(true)
    await page.getByRole('button', { name: '返回对话' }).click()
    await expect(draft).toHaveValue('切换后保留')
    await page.goto('http://localhost/?assistant=life&page=models&tab=workspace')
    await expect(title).toHaveText('账号与服务器')
    await expect(nav.locator('[aria-current]')).toHaveText('账号与服务器')
    await expect(page.getByLabel('服务器网址')).toBeVisible()
    expect(host.calls.some((c) => c.url === 'workspace' && c.method === 'POST')).toBe(false)
  } finally {
    await host.close()
  }
})

test('概览读取失败时入口仍可用，重新进入和跨午夜时更新统计', async ({ page }) => {
  let failed = true
  let requests = 3
  const host = await localHost(page, ({ url }) => {
    if (failed && (url === 'usage/today' || url === 'devices')) throw Error('UNAVAILABLE')
    if (url === 'usage/today') return requests
  })
  try {
    const midnight = await page.evaluate(() => new Date(2027, 0, 1).getTime())
    await page.clock.install({ time: midnight - 60_000 })
    await page.goto('http://localhost/?page=settings')
    const home = page.locator('.settings-home')
    await expect(home).toContainText('暂时无法读取目录')
    await expect(home).toContainText('暂时无法读取用量')
    failed = false
    await home.getByRole('button', { name: /^账号与服务器/ }).click()
    await expect(page.getByLabel('服务器网址')).toBeVisible()
    await page.getByRole('link', { name: '设置概览' }).click()
    await expect(home).toContainText('今天 3 次直连请求')
    await expect(home).not.toContainText('暂时无法读取')
    requests = 0
    await page.clock.fastForward(65_000)
    await expect(home).toContainText('今天 0 次直连请求')
  } finally {
    await host.close()
  }
})

test('窄窗下用分组选择器切换设置，返回对话可看全项目模式说明', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'desktop/settings/overview')
      return { phase: 'online', version: '0.2.28', folderCount: 2, boundCount: 1 }
  })
  try {
    await page.addInitScript(() => Object.assign(window, { __ARIA_DESKTOP__: true }))
    await page.goto('http://localhost/?page=plugins')
    const nav = page.getByRole('navigation', { name: '设置', exact: true })
    const names = [
      '设置概览',
      '模型',
      '目录与权限',
      '账号与服务器',
      '设备与连接',
      '插件',
      '个人记忆',
      '用量',
      '关于 Aria',
    ]
    await expect(nav.getByRole('link')).toHaveText(names)
    const select = page.getByRole('combobox', { name: '设置分类', exact: true })
    for (const width of [760, 450, 375, 320]) {
      await page.setViewportSize({ width, height: 520 })
      await expect(nav).toBeHidden()
      await expect(select).toBeInViewport({ ratio: 1 })
      await expect(select.locator('option')).toHaveText(names)
      await expect(select).toHaveValue('plugins')
      await select.selectOption('workspace')
      await expect(page.getByLabel('服务器网址')).toBeVisible()
      await expect(select).toHaveValue('workspace')
      await expect(page.getByRole('button', { name: '返回对话' })).toBeInViewport({ ratio: 1 })
      await select.selectOption('settings')
      await expect(page.locator('.settings-home strong')).toHaveText(names.slice(1))
      await expect(page.locator('.settings-home').getByRole('button', { name: /^用量 今天/ })).toBeInViewport({
        ratio: 1,
      })
      const about = page.locator('.settings-home').getByRole('button', { name: /^关于 Aria 版本/ })
      if (width < 450) await about.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await expect(about).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('button', { name: '返回对话' })).toBeInViewport({ ratio: 1 })
      expect(
        await page
          .locator('.space-side, .space-scroll')
          .evaluateAll((elements) => elements.every((el) => el.scrollWidth <= el.clientWidth)),
      ).toBe(true)
      await page.locator('.settings-home').getByRole('button', { name: /^插件/ }).click()
    }
    await page.getByRole('button', { name: '返回对话' }).click()
    await openTaskSettings(page)
    await page.getByRole('button', { name: '项目任务模式，自动' }).click()
    const dialog = page.getByRole('dialog', { name: '项目任务模式' })
    await expect(dialog.getByRole('button', { name: /^允许修改/ })).toBeInViewport({ ratio: 1 })
  } finally {
    await host.close()
  }
})

test('Mac 可清除损坏的服务器登录并直接使用本机，主动登录才填写账号', async ({ page }) => {
  const modulePath = '../apps/desktop/dist/host.js'
  const { openHost } = await import(modulePath)
  const dir = await mkdtemp(join(tmpdir(), 'aria-local-'))
  await writeFile(join(dir, 'workspace.enc'), 'damaged')
  const host = await openHost(dir, 'plugins', '2'.repeat(64), randomBytes(32))
  const changes: unknown[] = []
  try {
    await page.exposeFunction('invokeLocal', async (_: string, { payload }: { payload: WorkspaceRequest }) => {
      if (!payload) return { error: 'INVALID_MESSAGE' }
      if (payload.url === 'workspace' && payload.method === 'POST') changes.push(payload.body)
      if (payload.url === 'agent/list') return { data: { available: false, items: [] } }
      try {
        return { data: (await host.request(payload)) ?? null }
      } catch (e) {
        return { error: (e as Error).message }
      }
    })
    await page.addInitScript(() => {
      Object.assign(window, {
        __ARIA_LOCAL_CORE__: true,
        __TAURI__: { core: { invoke: Reflect.get(window, 'invokeLocal') } },
      })
    })
    await page.route('http://localhost/**', (route) => {
      const path = new URL(route.request().url()).pathname
      return route.fulfill({
        path: join('apps/desktop/frontend/dist', path === '/' ? 'index.html' : path.replace(/^\/assistant\//, '')),
      })
    })
    await page.goto('http://localhost/')
    const fields = page.locator('.account-settings input')
    await expect(page.getByRole('alert')).toContainText('无法读取上次的服务器登录信息')
    await expect(fields).toHaveCount(0)
    expect(changes).toEqual([])
    await page.getByRole('button', { name: '清除失效登录并使用本机' }).click()
    const input = page.getByLabel('发送消息')
    await expect(input).toBeVisible()
    await expect(fields).toHaveCount(0)
    expect(await host.request({ url: 'workspace', method: 'GET', assistant: 'main' })).toEqual({ remote: null })
    await input.fill('仅本机草稿')
    await expect(page.getByRole('button', { name: '登录服务器', exact: true })).toHaveCount(0)
    await page.locator('.settings-shortcuts').click()
    await page.locator('.workspace-link').click()
    await expect(fields).toHaveCount(3)
    await expect(page.getByLabel('服务器网址')).toBeVisible()
    await expect(page.getByLabel('用户名')).toBeVisible()
    await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '登录并切换工作区' })).toBeDisabled()
    await page.getByRole('button', { name: '返回对话' }).click()
    await expect(input).toHaveValue('仅本机草稿')
    expect(changes).toEqual([{ logout: true }])
  } finally {
    await page.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('账号使用服务端启动模型，重启延续登录，更改密码保留历史并撤销旧登录，远端设置隔离本机', async ({ page }) => {
  test.setTimeout(120000)
  const dir = await mkdtemp(join(tmpdir(), 'aria-remote-'))
  const requests: string[] = []
  const gateway = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    requests.push(body.model)
    if (req.headers.authorization !== 'Bearer service-only') return res.writeHead(401).end()
    const fn =
      body.tools?.[0]?.function?.name === 'aria_intent'
        ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
        : { name: 'aria_finish', arguments: JSON.stringify({ text: '远端模型回答' }) }
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [
          { message: { tool_calls: [{ type: 'function', id: 'c', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      }),
    )
  })
  async function listen(server: typeof gateway) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('port')
    return addr.port
  }
  const endpoint = 'http://127.0.0.1:' + (await listen(gateway))
  const probe = createServer()
  const port = String(await listen(probe))
  await new Promise<void>((done) => probe.close(() => done()))
  const origin = 'http://localhost:' + port
  const server = {
    PATH: process.env.PATH,
    ARIA_PORT: port,
    ARIA_DATA_DIR: dir,
  }
  const env = {
    ...server,
    ARIA_ALLOWED_PRIVATE_ORIGINS: endpoint,
    ARIA_DEFAULT_MODEL: 'openai',
    ARIA_OPENAI_MODEL: 'account-gpt',
    ARIA_OPENAI_API_KEY: 'service-only',
    ARIA_OPENAI_BASE_URL: endpoint + '/v1',
  }
  const setPassword = (password: string) =>
    execFileSync(process.execPath, ['apps/server/user-set.mjs', 'user1'], { env, input: password + '\n' })
  let proc: ReturnType<typeof spawn> | undefined
  async function start(config: NodeJS.ProcessEnv = env) {
    proc = spawn(process.execPath, ['apps/server/dist/main.js'], { env: config, stdio: ['ignore', 'pipe', 'inherit'] })
    for await (const line of createInterface({ input: proc.stdout! })) if (line.startsWith('ARIA_READY ')) return
    throw Error('server failed to start')
  }
  async function stop() {
    if (proc && proc.signalCode === null && proc.exitCode === null) {
      const done = once(proc, 'exit')
      proc.kill('SIGTERM')
      await done
    }
  }
  function post(action: string, body: object, token?: string) {
    return fetch(origin + '/api/workspace/v1/' + action, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aria-client': 'workspace-v1',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    })
  }
  async function login(password: string) {
    const response = await post('login', { username: 'user1', password })
    expect(response.status).toBe(200)
    return (await response.json()).token as string
  }
  try {
    setPassword('temporary-pass-one')
    await start()
    let token = await login('temporary-pass-one')
    const command = async (url: string, body?: object, modelRouteId?: string) => {
      const response = await post(
        'request',
        { url, assistant: 'main', method: body ? 'POST' : 'GET', body, modelRouteId },
        token,
      )
      expect(response.status).toBe(200)
      const raw = await response.text()
      expect(raw).not.toContain('service-only')
      return JSON.parse(raw).data
    }
    const session = await command('session')
    expect(session).toMatchObject({ authMode: 'account', profile: 'openai', model: 'account-gpt' })
    expect((await command('models')).profiles.map((p: { model: string }) => p.model)).toEqual(['account-gpt'])
    const path = 'conversations/' + (await command('conversations', {})).conversationId
    await command(path + '/messages', { text: '问个问题', clientMessageId: 'first' }, session.modelRouteId)
    await expect
      .poll(async () => JSON.stringify((await command(path)).messages), { timeout: 18000 })
      .toContain('远端模型回答')
    expect(requests).toEqual(['account-gpt', 'account-gpt'])
    expect(await (await fetch(origin + '/api/conversations')).json()).toEqual([])
    await stop()
    await start()
    expect(JSON.stringify((await command(path)).messages)).toContain('远端模型回答')
    await stop()
    setPassword('temporary-pass-two')
    await start()
    expect((await post('request', { url: 'session', assistant: 'main', method: 'GET' }, token)).status).toBe(401)
    expect((await post('login', { username: 'user1', password: 'temporary-pass-one' })).status).toBe(401)
    token = await login('temporary-pass-two')
    expect(JSON.stringify((await command(path)).messages)).toContain('远端模型回答')
    await stop()
    // An account can still open its own history after the server removes its last model.
    await start(server)
    token = await login('temporary-pass-two')
    const empty = await command('session')
    expect(empty).toMatchObject({ authMode: 'account', profile: 'unconfigured', model: '' })
    expect(await command('models')).toMatchObject({ localModels: false, profiles: [] })
    const history = (await command(path)).messages
    expect(JSON.stringify(history)).toContain('远端模型回答')
    const blocked = await post(
      'request',
      {
        url: path + '/messages',
        assistant: 'main',
        method: 'POST',
        modelRouteId: empty.modelRouteId,
        body: { clientMessageId: 'no-model', text: '这条消息不应发出' },
      },
      token,
    )
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ code: 'MODEL_REQUIRED' })
    expect((await command(path)).messages).toEqual(history)
    expect(requests).toHaveLength(2)

    const host = await localHost(page)
    try {
      await page.addInitScript(() => Object.assign(window, { __ARIA_DESKTOP__: true }))
      await page.goto('http://localhost/?page=workspace')
      await page.getByLabel('服务器网址').fill(origin)
      await page.getByLabel('用户名').fill('user1')
      await page.getByLabel('密码', { exact: true }).fill('temporary-pass-two')
      await page.getByRole('button', { name: '登录并切换工作区' }).click()
      await expect(page.locator('.sidebar-settings')).toContainText('远端 · user1')
      const firstRemote = host.calls.length
      for (const target of ['settings', 'devices', 'connection', 'about', 'models']) {
        await page.goto('http://localhost/?page=' + target)
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('账号与服务器')
      }
      const nav = page.getByRole('navigation', { name: '设置', exact: true })
      await expect(nav.getByRole('link')).toHaveText(['账号与服务器', '插件'])
      await nav.getByText('插件').click()
      await expect(page.getByRole('region', { name: '插件管理' })).toBeVisible()
      await expect(page.locator('.plugin-tabs, .management-tabs, .settings-home')).toHaveCount(0)
      await page.setViewportSize({ width: 375, height: 640 })
      const select = page.getByRole('combobox', { name: '设置分类' })
      await expect(select.locator('option')).toHaveText(['账号与服务器', '插件'])
      await select.selectOption('workspace')
      await expect(page.getByRole('button', { name: '退出登录并返回本机' })).toBeVisible()
      expect(
        host.calls
          .slice(firstRemote)
          .filter(({ url }) => /^(desktop|devices|usage|library|drafts|personal|extensions)/.test(url)),
      ).toEqual([])
    } finally {
      await host.close()
    }
  } finally {
    await stop()
    gateway.closeAllConnections()
    gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('任务设置独立于发送区，组字保留草稿，菜单和弹窗关闭后焦点返回', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.goto('http://localhost/')
    const settings = page.getByRole('button', { name: '设置', exact: true })
    const menu = page.getByRole('button', { name: '设置快捷菜单' })
    await page.setViewportSize({ width: 990, height: 720 })
    await expect(settings).toContainText('本机 · 工作助手')
    expect(
      await settings
        .locator('small, small span')
        .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth)),
    ).toBe(true)
    await settings.click()
    await expect(page).toHaveURL(/page=settings/)
    await page.locator('.settings-home').getByRole('button', { name: /^模型/ }).click()
    await expect(page).toHaveURL(/page=models/)
    await expect(page.locator('.quick-menu')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(settings).toBeFocused()
    await menu.click()
    await page.keyboard.press('Escape')
    await expect(menu).toBeFocused()
    await menu.click()
    await page.mouse.click(2, 2)
    await expect(menu).toBeFocused()
    const text = page.getByLabel('发送消息')
    await text.fill('保留草稿')
    await text.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await text.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
    const row = page.getByRole('group', { name: '任务设置' })
    await expect(row.locator('.step-trigger')).toBeHidden()
    await expect(row.locator('.mode-trigger')).toBeHidden()
    await expect(page.locator('.composer .step-trigger, .composer .mode-trigger')).toHaveCount(0)
    for (const width of [760, 480, 320]) {
      await page.setViewportSize({ width, height: 640 })
      for (const item of [row, page.locator('.composer .controls')]) {
        await expect(item).toBeInViewport({ ratio: 1 })
        expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      }
    }
    await openTaskSettings(page)
    const step = row.getByRole('button', { name: /^步数上限/ })
    await step.click()
    await page.getByLabel('自定义步数').fill('32')
    await page.mouse.click(2, 2)
    await expect(step).toBeFocused()
    await expect(step).toHaveAccessibleName(/自动/)
    await expect(text).toHaveValue('保留草稿')
    expect(host.calls.filter((c) => c.url.endsWith('/messages') && c.method === 'POST')).toEqual([])
  } finally {
    await host.close()
  }
})

test('插件提交时显示动作并防重，失败保留原值，可重新提交', async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  let attempts = 0
  const host = await localHost(page, async ({ url, method }, forward) => {
    if (url === 'plugins' && method === 'POST' && ++attempts === 1) {
      await gate.promise
      throw Error('INVALID_MESSAGE')
    }
    return forward()
  })
  try {
    await page.goto('http://localhost/?page=plugins')
    const toggle = page.getByRole('switch', { name: '插件 clock', exact: true })
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(toggle).toBeDisabled()
    await expect(toggle).toHaveAttribute('aria-busy', 'true')
    await expect(page.getByRole('status').filter({ hasText: '正在停用' })).toBeVisible()
    await toggle.evaluate((el) => (el as HTMLButtonElement).click())
    gate.resolve()
    await expect(page.locator('.plugin-manager [role=alert]')).toBeVisible()
    await expect(toggle).toBeChecked()
    expect(attempts).toBe(1)
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await expect(page.locator('.plugin-manager [role=alert]')).toHaveCount(0)
    expect(attempts).toBe(2)
  } finally {
    gate.resolve()
    await host.close()
  }
})
