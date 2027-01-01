import { test as base, expect, type Page } from '@playwright/test'
import { localHost } from './local-host.js'

const now = Date.now()
const snapshot = {
  version: '0.1.7',
  local: true,
  name: '我的 MacBook',
  deviceId: 'mac-01',
  revision: 8,
  fingerprint: '1234567890abcdef1234567890abcdef',
  folders: [{ id: 'local-a', alias: '项目资料', bound: true }],
  modelOrigins: ['https://example.org'],
  status: '已连接',
  connection: {
    phase: 'online',
    connectedAt: now - 123000,
    lastReceivedAt: now,
    syncedAt: now,
    policy: {
      folderBound: true,
      calendarBound: false,
      enabled: false,
      fileSearch: true,
      fileRead: true,
      reportRead: false,
      search: false,
      calendarRead: false,
      calendarWrite: false,
    },
    activity: [
      { time: now, kind: 'tool', label: '检索文件', detail: '成功' },
      { time: now - 5000, kind: 'policy', label: '策略已同步', detail: 'v8' },
      { time: now - 123000, kind: 'connection', label: '已连接本机助手', detail: '' },
    ],
  },
}

// The Mac harness checks actual native sheets. Here the fixture controls
// cancellation, disconnection and resynchronization in the packaged UI.
async function desktop(page: Page) {
  const state = structuredClone(snapshot)
  const system = { confirm: false, unavailable: false }
  const host = await localHost(page, ({ url, method, body }) => {
    const { version, folders, connection, modelOrigins, revision } = state
    const { phase } = connection
    if (url === 'devices')
      return {
        device: { name: state.name, online: phase === 'online' },
        roots: folders,
        revision,
        available: true,
        enabled: true,
        grants: [],
        history: [],
        filesSupported: true,
        fileSearchEnabled: true,
      }
    if (url === 'devices/change') {
      const { kind, rootId } = body as { kind: string; rootId: string }
      const folder = folders.find((f) => f.id === rootId)
      if (!folder) throw Error('ROOT_CHANGED')
      folder.bound = kind === 'bind'
      state.revision++
      return true
    }
    if (!url.startsWith('desktop/settings/')) return
    if (system.unavailable) throw Error('UNAVAILABLE')
    if (method === 'GET') {
      if (url === 'desktop/settings/overview')
        return { phase, version, folderCount: folders.length, boundCount: folders.filter((f) => f.bound).length }
      if (url === 'desktop/settings/connection') return state
      if (url === 'desktop/settings/devices') return { phase, folders }
      if (url === 'desktop/settings/models') return { modelOrigins }
      if (url === 'desktop/settings/about') return { version }
      throw Error('FORBIDDEN')
    }
    if (!system.confirm) return false
    const { action, alias, id, origin } = body as { action: string; alias: string; id: string; origin: string }
    if (action === 'removeFolder') state.folders = folders.filter((f) => f.id !== id)
    else if (action === 'addFolder') {
      if (folders.some((f) => f.alias === alias)) throw Error('DIRECTORY_ALIAS_EXISTS')
      folders.push({ id: 'new-root', alias, bound: false })
    } else if (action === 'revokeOrigin') state.modelOrigins = modelOrigins.filter((o) => o !== origin)
    else throw Error('FORBIDDEN')
    return true
  })
  await page.addInitScript(() => {
    Object.assign(window, { __ARIA_DESKTOP__: true })
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (s: string) => Reflect.set(window, 'copied', s) },
    })
  })
  return {
    state,
    system,
    host,
    requests: () => host.calls.filter((c) => c.url.startsWith('desktop/settings/')),
    changes: () =>
      host.calls
        .filter((c) => c.method === 'POST' && (c.url.startsWith('desktop/settings/') || c.url === 'devices/change'))
        .map((c) => c.body),
  }
}
const test = base.extend<{ mac: Awaited<ReturnType<typeof desktop>> }>({
  mac: async ({ page }, use) => {
    const mac = await desktop(page)
    try {
      await use(mac)
    } finally {
      await mac.host.close()
    }
  },
})
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const copied = (page: Page) => page.evaluate(() => Reflect.get(window, 'copied'))
const fits = async (page: Page) =>
  expect(
    await page
      .locator('.space-side,.space-scroll,.device-box,.settings-list')
      .evaluateAll((elements) => elements.length > 0 && elements.every((el) => el.scrollWidth <= el.clientWidth)),
  ).toBe(true)
async function capture(page: Page, file: string) {
  await fits(page)
  await page.locator('.space').screenshot({ path: test.info().outputPath(file + '.png') })
}

test('设置快捷键和菜单栏打开同一概览，分类按需读取，返回原对话保留草稿', async ({ page, mac }) => {
  await page.setViewportSize({ width: 1080, height: 760 })
  await page.goto('http://localhost/?assistant=life')
  const input = page.getByLabel('发送消息')
  await input.fill('继续写我的草稿')
  expect(mac.requests()).toEqual([])
  await input.press('Meta+,')
  const overview = page.locator('.settings-home')
  await expect(overview).toContainText('在线 · 策略已同步')
  await expect(overview).toContainText('版本 0.1.7')
  await expect(page.locator('.management-tabs,.device-window,.model-tabs')).toHaveCount(0)
  expect(mac.requests().every((c) => c.url === 'desktop/settings/overview')).toBe(true)
  await capture(page, 'overview')
  await overview.getByRole('button', { name: /^关于 Aria/ }).click()
  await expect(page.locator('.aria-about')).toContainText('版本 0.1.7')
  await expect
    .poll(() => page.locator('.aria-about img').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0)
  await button(page, '复制版本号').click()
  expect(await copied(page)).toBe('0.1.7')
  await page.evaluate(() => window.dispatchEvent(new Event('aria-open-settings')))
  await expect(overview).toBeVisible()
  await page.setViewportSize({ width: 450, height: 520 })
  await capture(page, 'overview-small')
  await button(page, '返回对话').click()
  await expect(page).toHaveURL('http://localhost/?assistant=life')
  await expect(input).toHaveValue('继续写我的草稿')
  expect(mac.changes()).toEqual([])
})

test('设备与连接可核对指纹、筛选活动，断线后清除过期权限与记录', async ({ page, mac }) => {
  await page.setViewportSize({ width: 1080, height: 760 })
  await page.goto('http://localhost/?page=connection')
  const connection = page.locator('.connection-page')
  await expect(connection).toContainText('我的 MacBook')
  await expect(connection).toContainText('本机私有管道')
  await expect(connection).toContainText('已关闭')
  await expect(page.locator('.connection-events li')).toHaveCount(2)
  await expect(connection).not.toContainText('检索文件')
  await page.getByText('连接详情', { exact: true }).click()
  await expect(connection).toContainText('1234 5678 90ab cdef')
  await capture(page, 'connection')
  await button(page, '复制设备 ID').click()
  expect(await copied(page)).toBe('mac-01')
  await button(page, '复制本机指纹').click()
  expect(await copied(page)).toBe(snapshot.fingerprint)
  await button(page, '连接').click()
  await expect(page.locator('.connection-events li')).toContainText('已连接本机助手')
  await button(page, '策略').click()
  await expect(page.locator('.connection-events li')).toContainText('策略已同步')
  await page.setViewportSize({ width: 360, height: 660 })
  await capture(page, 'connection-small')
  mac.state.status = '连接中断，正在重连'
  mac.state.connection.phase = 'reconnecting'
  mac.state.connection.activity = []
  await expect(connection).toContainText('暂无设备活动')
  await expect(connection).toContainText('正在重连')
  await expect(connection).not.toContainText('已关闭')
  await expect(connection.locator('.connection-metrics dd')).toHaveText(['—', '待同步', '待同步'])
  await expect(button(page, '策略')).toHaveAttribute('aria-pressed', 'true')
  expect(mac.changes()).toEqual([])
  expect(mac.requests().every((c) => c.url === 'desktop/settings/connection')).toBe(true)
})

test('目录可绑定和解除，移除仅提交指定目录标识，取消保持原状', async ({ page, mac }) => {
  mac.state.folders.push({ id: 'two', alias: '第二个资料目录', bound: false })
  await page.goto('http://localhost/?page=devices')
  const roots = page.locator('.bound-root')
  await expect(roots.first()).toContainText('已绑定')
  await expect(roots.last()).toContainText('按会话授权')
  await expect(page.locator('.device-shortcut,.device-window')).toHaveCount(0)
  expect(mac.changes()).toEqual([])
  await roots.last().getByRole('button', { name: '绑定文件目录' }).click()
  await expect(roots.last()).toContainText('已绑定')
  await roots.first().getByRole('button', { name: '解除目录绑定' }).click()
  await expect(roots.first()).toContainText('按会话授权')
  expect(mac.changes()).toEqual([
    { kind: 'bind', rootId: 'two', revision: 8 },
    { kind: 'unbind', rootId: 'local-a', revision: 9 },
  ])
  const remove = button(page, '移除目录 第二个资料目录')
  await remove.click()
  await expect(remove).toBeEnabled()
  await expect(roots).toHaveCount(2)
  mac.system.confirm = true
  await remove.click()
  await expect(roots).toHaveCount(1)
  await expect(roots).toContainText('项目资料')
  expect(mac.changes().slice(-2)).toEqual(Array(2).fill({ action: 'removeFolder', id: 'two' }))
  await page.getByText('目录访问说明').click()
  await expect(page.locator('.folder-capabilities')).toContainText('允许检索')
  await expect(button(page, '关闭助手级授权')).toBeVisible()
})

test('添加目录保留未提交的表单，只向系统提交别名和排除项', async ({ page, mac }) => {
  await page.setViewportSize({ width: 1080, height: 760 })
  await page.goto('http://localhost/?page=devices')
  await button(page, '添加目录').click()
  const alias = page.getByLabel('目录别名')
  const exclusions = page.getByLabel('排除的子目录名')
  await alias.fill('  私人资料  ')
  await exclusions.fill('草稿， 私人, ')
  await capture(page, 'folders')
  for (const width of [450, 320, 760, 1024]) {
    await page.setViewportSize({ width, height: 580 })
    await expect(alias).toHaveValue('  私人资料  ')
    await expect(page.locator('.space-category')).toHaveValue('devices')
    await fits(page)
    if (width === 450) await capture(page, 'folders-small')
  }
  expect(mac.changes()).toEqual([])
  const choose = button(page, '选择目录…')
  await choose.click()
  await expect(choose).toBeEnabled()
  await expect(alias).toHaveValue('  私人资料  ')
  expect(mac.changes()).toEqual([{ action: 'addFolder', alias: '私人资料', exclude: ['草稿', '私人'] }])
  mac.system.confirm = true
  await alias.fill('项目资料')
  await choose.click()
  await expect(page.locator('.local-folders')).toContainText('目录别名已被使用')
  await expect(exclusions).toHaveValue('草稿， 私人, ')
  await alias.fill('私人资料')
  await choose.click()
  await expect(alias).toHaveCount(0)
  await expect(page.locator('.bound-root').last()).toContainText('私人资料')
  await expect(page.locator('.bound-root').last()).toContainText('按会话授权')
  await button(page, '添加目录').click()
  await expect(alias).toHaveValue('')
  await expect(exclusions).toHaveValue('')
})

test('模型连接授权可撤销，取消保留，窄窗无需第二套导航', async ({ page, mac }) => {
  await page.setViewportSize({ width: 450, height: 620 })
  await page.goto('http://localhost/?page=settings')
  await page.getByRole('combobox', { name: '设置分类' }).selectOption('models')
  const revoke = button(page, '撤销授权 https://example.org')
  await expect(revoke).toBeVisible()
  await expect(page.locator('.management-tabs,.model-tabs')).toHaveCount(0)
  expect(mac.changes()).toEqual([])
  await capture(page, 'models-small')
  await revoke.click()
  await expect(revoke).toBeEnabled()
  mac.system.confirm = true
  await revoke.click()
  await expect(revoke).toHaveCount(0)
  await expect(page.locator('.connection-grants')).toContainText('已撤销授权')
  await expect(page.getByRole('combobox', { name: '设置分类' })).toHaveValue('models')
  expect(mac.changes()).toEqual(Array(2).fill({ action: 'revokeOrigin', origin: 'https://example.org' }))
})

test('本机状态读取失败时仍可使用账号设置，自动重试后恢复，离开页面停止读取', async ({ page, mac }) => {
  mac.system.unavailable = true
  await page.clock.install()
  await page.goto('http://localhost/?page=connection')
  await expect(page.locator('.space-scroll')).toContainText('正在重试')
  await page.getByRole('link', { name: '账号与服务器' }).click()
  await expect(page.getByLabel('服务器网址')).toBeVisible()
  await page.getByRole('link', { name: '设备与连接' }).click()
  await expect(page.locator('.space-scroll')).toContainText('正在重试')
  mac.system.unavailable = false
  await expect(page.locator('.connection-page')).toContainText('我的 MacBook')
  await page.getByRole('link', { name: '关于 Aria' }).click()
  await expect(page.locator('.aria-about')).toContainText('版本 0.1.7')
  const count = mac.requests().length
  await page.clock.fastForward(8_000)
  expect(mac.requests()).toHaveLength(count)
  expect(mac.changes()).toEqual([])
})

test('重连时概览同步更新连接和目录摘要，不读取具体目录或授权', async ({ page, mac }) => {
  await page.clock.install()
  await page.goto('http://localhost/?page=settings')
  const home = page.locator('.settings-home')
  await expect(home).toContainText('1 个目录 · 1 个已绑定')
  mac.state.connection.phase = 'reconnecting'
  await page.clock.fastForward(5100)
  await expect(home).toContainText('正在重连')
  await expect(home).toContainText('待同步')
  await expect(home).not.toContainText('已绑定')
  mac.state.connection.phase = 'online'
  mac.state.folders[0]!.bound = false
  await page.clock.fastForward(5100)
  await expect(home).toContainText('在线 · 策略已同步')
  await expect(home).toContainText('1 个目录 · 按会话授权')
  expect(mac.requests().every((c) => c.url === 'desktop/settings/overview')).toBe(true)
  expect(mac.host.calls.some((c) => c.url === 'devices')).toBe(false)
})

test('菜单栏可收起快捷菜单打开设置，切换时保护未保存的模型弹窗', async ({ page, mac }) => {
  await page.goto('http://localhost/')
  await button(page, '设置快捷菜单').click()
  await expect(page.locator('.quick-menu')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('aria-open-settings')))
  await expect(page.locator('.quick-menu')).toHaveCount(0)
  await expect(page.locator('.settings-home')).toBeVisible()
  await page.getByRole('link', { name: '模型', exact: true }).click()
  await button(page, '新增模型').click()
  await page.getByLabel('提供方名称').fill('保留编辑内容')
  await page.evaluate(() => window.dispatchEvent(new Event('aria-open-settings')))
  await page.evaluate(() => window.dispatchEvent(new Event('aria-return-chat')))
  await expect(page.getByLabel('提供方名称')).toHaveValue('保留编辑内容')
  await button(page, '关闭').click()
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.settings-home')).toBeVisible()
  expect(mac.changes()).toEqual([])
})
