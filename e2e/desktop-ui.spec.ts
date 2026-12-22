import { test, expect, type Page } from '@playwright/test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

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
async function launch(page: Page, starting = false) {
  await page.addInitScript(
    ({ initial, starting }) => {
      let state = starting ? null : initial
      const calls: string[] = []
      Object.assign(window, {
        calls,
        update: (next: typeof state) => {
          state = next
        },
        __TAURI__: {
          core: {
            invoke: async (cmd: string, args: unknown) => {
              if (cmd === 'status') {
                if (!state) throw Error('not ready')
                Reflect.set(window, 'statusArgs', args)
                return state
              }
              if (cmd === 'choose' || cmd === 'revoke_model_origin') Reflect.set(window, cmd, args)
              if (cmd === 'unbind') Reflect.set(window, 'removed', args)
              calls.push(cmd)
            },
          },
        },
      })
    },
    { initial: snapshot, starting },
  )
  await page.goto(pathToFileURL(resolve('apps/desktop/ui/index.html')).href)
}
const calls = (page: Page) => page.evaluate(() => Reflect.get(window, 'calls'))
const update = (page: Page, state: unknown) => page.evaluate((s) => Reflect.get(window, 'update')(s), state)
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('概览仅显示本机资源，断线后不展示过期权限', async ({ page }) => {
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
  await expect(dialog).toContainText('本机私有管道')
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

test('只有主动操作才请求系统访问，移除目录和撤销模型授权需要确认', async ({ page }) => {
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
  const revoke = button(page, '撤销授权 https://example.org')
  await revoke.click()
  await button(page, '取消').click()
  expect(await calls(page)).toEqual([])
  await revoke.click()
  await button(page, '确认撤销授权').click()
  expect(await calls(page)).toEqual(['revoke_model_origin'])
  expect(await page.evaluate(() => Reflect.get(window, 'revoke_model_origin'))).toEqual({
    origin: 'https://example.org',
  })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(460)
})

test('本机管理不提供 Web 配对或工具共享，远端工作区须手动打开', async ({ page }) => {
  await launch(page)
  await expect(page.locator('#connected')).toBeVisible()
  await expect(page.locator('#tool-mode, #open-web, #pair, #sharing, #disconnect, #cancel-pair')).toHaveCount(0)
  await expect(page.getByLabel('配对码')).toHaveCount(0)
  expect(await page.evaluate(() => Reflect.get(window, 'statusArgs'))).toBeUndefined()
  await expect(page.locator('#open-workspace')).toBeHidden()
  await page.getByText('高级', { exact: true }).click()
  expect(await calls(page)).toEqual([])
  await button(page, '远端工作区').click()
  expect(await calls(page)).toEqual(['show_workspace'])
})

test('设备活动仅展示本机连接与策略，不触发工具请求', async ({ page }) => {
  await launch(page)
  await button(page, '查看全部').click()
  await expect(button(page, '工具调用')).toHaveCount(0)
  await expect(page.getByRole('listitem')).toHaveCount(2)
  await button(page, '连接').click()
  await expect(page.getByRole('listitem')).toContainText('已连接本机助手')
  await button(page, '策略').click()
  await expect(page.getByRole('listitem')).toContainText('策略已同步')
  expect(await calls(page)).toEqual([])
})

test('本机工具暂不可用仍可管理远端工作区，重试成功后保留高级设置', async ({ page }) => {
  await launch(page, true)
  await expect(page.locator('#startup')).toContainText('正在重试')
  await expect(page.locator('#connected')).toBeHidden()
  await page.getByText('高级', { exact: true }).click()
  await button(page, '远端工作区').click()
  expect(await calls(page)).toEqual(['show_workspace'])
  await update(page, snapshot)
  await expect(page.locator('#connected')).toBeVisible()
  await expect(page.locator('#startup')).toBeHidden()
  await expect(button(page, '远端工作区')).toBeVisible()
})

test('从本机管理返回对话', async ({ page }) => {
  await launch(page)
  await button(page, '返回对话').click({ timeout: 2000 })
  expect(await calls(page)).toEqual(['show_chat'])
})

test('本机管理可打开提供方管理', async ({ page }) => {
  await page.setViewportSize({ width: 450, height: 520 })
  await launch(page)
  await button(page, '提供方管理').click()
  expect(await calls(page)).toEqual(['show_models'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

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
  await expect(page.locator('#folder-list .folder-row').first()).toContainText('已绑定')
  await expect(page.locator('#folder-list .folder-row').last()).toContainText('按会话授权')
  await button(page, '移除目录 第二个资料目录').click()
  await expect(page.getByRole('dialog')).toContainText('第二个资料目录')
  await button(page, '确认移除目录').click()
  expect(await page.evaluate(() => Reflect.get(window, 'removed'))).toEqual({ id: 'two' })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})

test('添加目录仅提交本机别名与排除项，刷新保留标签并清除过期活动', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 680 })
  await launch(page)
  await button(page, '文件目录').click()
  await page.getByLabel('目录别名').fill('  私人资料  ')
  await page.getByLabel('排除的子目录名').fill('草稿， 私人, ')
  await button(page, '添加目录…').click()
  expect(await page.evaluate(() => Reflect.get(window, 'choose'))).toEqual({
    alias: '私人资料',
    exclude: ['草稿', '私人'],
  })
  await button(page, '设备活动').click()
  await expect(page.locator('#history')).toContainText('已连接本机助手')
  await update(page, { ...snapshot, connection: { ...snapshot.connection, activity: [] } })
  await expect(page.locator('#history')).toHaveText('暂无设备活动')
  await expect(page.locator('.management-tabs [aria-current]')).toHaveText('设备活动')
  expect(await calls(page)).toEqual(['choose'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})
