import { test, expect, type Page } from '@playwright/test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const now = Date.now()
const snapshot = {
  version: '0.1.7',
  paired: true,
  name: '我的 MacBook',
  deviceId: 'mac-01',
  revision: 8,
  url: 'wss://aria.example.com/api/device',
  fingerprint: '1234567890abcdef1234567890abcdef',
  alias: '项目资料',
  calendar: '个人日历',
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
      { time: now - 123000, kind: 'connection', label: '已连接服务端', detail: '' },
    ],
  },
}
async function launch(page: Page, paired = true) {
  await page.addInitScript(
    ({ initial, paired }) => {
      let state = paired
        ? initial
        : { ...initial, paired, url: '', name: '', status: '未配对', connection: { phase: 'unpaired' } }
      const calls: string[] = []
      Object.assign(window, {
        calls,
        update: (next: typeof state) => {
          state = next
        },
        __TAURI__: {
          core: {
            invoke: async (cmd: string, args: unknown) => {
              if (cmd === 'status') return state
              if (cmd === 'unbind') Reflect.set(window, 'removed', args)
              calls.push(cmd)
              if (cmd === 'calendars') return [{ title: '测试日历', source: '本地', native: 'test-only' }]
            },
          },
        },
      })
    },
    { initial: snapshot, paired },
  )
  await page.goto(pathToFileURL(resolve('apps/desktop/ui/index.html')).href)
}
const calls = (page: Page) => page.evaluate(() => Reflect.get(window, 'calls'))
const update = (page: Page, state: unknown) => page.evaluate((s) => Reflect.get(window, 'update')(s), state)
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('概览只展示文件目录，断线后不展示过期权限', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 680 })
  await launch(page)
  await expect(page.getByRole('heading', { name: '连接概览' })).toBeVisible()
  await expect(page.getByText('我的 MacBook', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('已绑定', { exact: true }).filter({ visible: true })).toBeVisible()
  await expect(page.getByText('系统日历')).toHaveCount(0)
  await expect(page.locator('#calendar, #calendar-form')).toHaveCount(0)
  await expect(page.locator('.events').getByText('检索文件')).toHaveCount(0)
  await button(page, '连接详情').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('mac-01')
  await expect(dialog).toContainText('1234 5678 90ab cdef')
  await expect(dialog).toContainText('WSS')
  await page.keyboard.press('Escape')
  await update(page, {
    ...snapshot,
    status: '连接中断，正在重连',
    connection: { ...snapshot.connection, phase: 'reconnecting', connectedAt: null, policy: null },
  })
  await expect(page.getByText('正在重连', { exact: true })).toBeVisible()
  await expect(page.getByText('已绑定', { exact: true }).filter({ visible: true })).toHaveCount(0)
  await expect(page.getByText('待同步', { exact: true }).filter({ visible: true })).toHaveCount(1)
  expect(await calls(page)).toEqual([])
})

test('只有主动操作才请求系统访问，移除和断开需要确认', async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 600 })
  await launch(page)
  await button(page, '文件目录').click()
  await expect(page.getByText('项目资料', { exact: true }).filter({ visible: true })).toBeVisible()
  await button(page, '移除目录').click()
  await button(page, '取消').click()
  await expect(button(page, '系统日历')).toHaveCount(0)
  expect(await calls(page)).toEqual([])
  await button(page, '设备活动').click()
  await expect(page.locator('.events').getByText('检索文件')).toHaveCount(0)
  await button(page, '连接概览').click()
  await button(page, '连接详情').click()
  await button(page, '断开配对').click()
  await button(page, '取消').click()
  expect(await calls(page)).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(460)
})

test('配对请求待确认时保留指纹，成功后进入概览', async ({ page }) => {
  await launch(page, false)
  await page.getByLabel('配对码').fill('12345678')
  await button(page, '请求配对').click()
  await expect(page.getByLabel('配对码')).toHaveValue('')
  await update(page, {
    ...snapshot,
    paired: false,
    status: '请在「个人空间 → 设备与权限」中核对指纹并确认配对',
    connection: { phase: 'pending' },
  })
  await expect(page.getByText('等待确认配对', { exact: true })).toBeVisible()
  await expect(page.getByText(/1234 5678 90ab cdef/).first()).toBeVisible()
  await update(page, snapshot)
  await expect(page.getByRole('heading', { name: '连接概览' })).toBeVisible()
  expect(await calls(page)).toEqual(['pair'])
})

test('网页入口与活动筛选不触发新的配对或工具请求', async ({ page }) => {
  await launch(page)
  await button(page, '打开网页版').click({ timeout: 2500 })
  await button(page, '查看全部').click()
  await expect(button(page, '工具调用')).toHaveCount(0)
  await expect(page.getByRole('listitem')).toHaveCount(2)
  await button(page, '连接').click()
  await expect(page.getByRole('listitem')).toContainText('已连接服务端')
  await button(page, '策略').click()
  await expect(page.getByRole('listitem')).toContainText('策略已同步')
  expect(await calls(page)).toEqual(['open_web'])
})

test('未配对时也可进入聊天，服务启动失败能在本地重试', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: string[] = []
    Object.assign(window, {
      calls,
      __TAURI__: {
        core: {
          invoke: async (cmd: string) => {
            calls.push(cmd)
            if (cmd === 'chat_target') {
              if (calls.length === 1) throw Error('not ready')
              return 'http://localhost:3210/'
            }
          },
        },
      },
    })
  })
  await page.route('http://localhost:3210/', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>对话已加载</h1>' }),
  )
  await page.goto(pathToFileURL(resolve('apps/desktop/ui/chat.html')).href)
  await expect(page.getByText('暂时无法打开对话')).toBeVisible()
  await button(page, '本机管理').click()
  expect(await calls(page)).toEqual(['chat_target', 'show_device'])
  await button(page, '重新连接').click()
  await expect(page.getByText('对话已加载')).toBeVisible()
})

test('未配对也能从本机管理返回对话', async ({ page }) => {
  await launch(page, false)
  await button(page, '返回对话').click({ timeout: 2000 })
  expect(await calls(page)).toEqual(['show_chat'])
})

for (const paired of [true, false]) {
  test((paired ? '已配对' : '未配对') + '的本机管理可打开提供方管理', async ({ page }) => {
    await page.setViewportSize({ width: 450, height: 520 })
    await launch(page, paired)
    await button(page, '提供方管理').click()
    expect(await calls(page)).toEqual(['show_models'])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('本机管理在缩放后保留标签顺序、当前页面和表单', async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 760 })
  await launch(page)
  const tabs = page.getByRole('navigation', { name: '本机管理' })
  const names = ['连接概览', '文件目录', '设备活动', '提供方管理']
  await expect(tabs.getByRole('button')).toHaveText(names)
  await tabs.getByRole('button', { name: '文件目录' }).click()
  const alias = page.getByLabel('目录别名')
  await alias.fill('保留的目录别名')
  for (const width of [450, 768, 1440]) {
    await page.setViewportSize({ width, height: 520 })
    await expect(tabs.getByRole('button')).toHaveText(names)
    await expect(tabs.locator('[aria-current]')).toHaveText('文件目录')
    await expect(alias).toHaveValue('保留的目录别名')
    const boxes = await tabs.getByRole('button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const { left, right, top } = button.getBoundingClientRect()
        return { left, right, top, fits: button.scrollWidth <= button.clientWidth }
      }),
    )
    expect(
      boxes.every(
        (b, i) => b.fits && b.top === boxes[0]!.top && b.right <= width && (!i || b.left >= boxes[i - 1]!.right),
      ),
    ).toBe(true)
  }
  await tabs.getByRole('button', { name: '设备活动' }).click()
  await expect(page.getByRole('heading', { name: '设备活动' })).toBeFocused()
  await page.keyboard.press('Escape')
  expect(await calls(page)).toEqual(['show_chat'])
})

test('多目录分别显示绑定状态，移除时只提交被确认的目录标识', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 620 })
  await launch(page)
  await update(page, {
    ...snapshot,
    folders: [
      { id: 'one', alias: '项目资料', bound: true },
      { id: 'two', alias: '第二个资料目录', bound: false },
    ],
  })
  await button(page, '文件目录').click()
  await expect(page.locator('.folder-row').first()).toContainText('已绑定')
  await expect(page.locator('.folder-row').last()).toContainText('按会话授权')
  await button(page, '移除目录 第二个资料目录').click()
  await expect(page.getByRole('dialog')).toContainText('第二个资料目录')
  await button(page, '确认移除目录').click()
  expect(await page.evaluate(() => Reflect.get(window, 'removed'))).toEqual({ id: 'two', web: false })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})

test('本机与 Web 工具分别管理，暂停共享保留配对，移除只针对所选一侧', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 680 })
  await launch(page)
  await update(page, {
    ...snapshot,
    local: true,
    sharing: true,
    folders: [{ id: 'local-a', alias: '私人目录', bound: true }],
  })
  const mode = page.locator('#tool-mode')
  await expect(mode).toBeVisible()
  await expect(page.locator('#sharing')).toBeHidden()
  await button(page, '文件目录').click()
  await expect(page.locator('#alias')).toContainText('私人目录')
  await update(page, { ...snapshot, sharing: false, folders: [{ id: 'remote-b', alias: '共享目录', bound: true }] })
  await mode.selectOption('web')
  await expect(page.locator('#status')).toHaveText('已暂停')
  await expect(page.locator('#sharing')).toContainText('本次运行启用')
  await expect(page.locator('#notice')).toContainText('保留 Web 配对')
  await expect(page.locator('.management-tabs [aria-current]')).toHaveText('文件目录')
  await expect(page.locator('#alias')).toContainText('共享目录')
  await button(page, '移除目录').click()
  await button(page, '确认移除目录').click()
  expect(await page.evaluate(() => Reflect.get(window, 'removed'))).toEqual({ id: 'remote-b', web: true })
  await button(page, '设备活动').click()
  await expect(page.locator('#history')).toContainText('已连接服务端')
  await update(page, { ...snapshot, local: true, connection: { ...snapshot.connection, activity: [] } })
  await mode.selectOption('local')
  await expect(page.locator('.management-tabs [aria-current]')).toHaveText('设备活动')
  await expect(page.locator('#history')).toHaveText('暂无设备活动')
  await button(page, '文件目录').click()
  await update(page, { ...snapshot, paired: false, sharing: false, connection: { phase: 'unpaired' } })
  await mode.selectOption('web')
  await expect(page.locator('#files-unpaired')).toBeVisible()
  await expect(page.locator('#files-paired')).toBeHidden()
  expect(await calls(page)).toEqual(['unbind'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})
