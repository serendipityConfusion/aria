import { test, expect } from '@playwright/test'
import { localHost } from './local-host.js'
test('本机命令行显示当前助手配置、不可用程序与目录权限', async ({ page }) => {
  const host = await localHost(page, async (payload, forward) => {
    const panel = await forward()
    if (payload.url !== 'library' || payload.method !== 'GET') return panel
    return {
      ...(panel as object),
      cli: {
        status: 'ready',
        entries: [
          {
            id: 'count',
            program: '/usr/bin/wc',
            shared: true,
            cliVersion: '2.3.1',
            mode: 'read',
            available: true,
            timeoutMs: 5000,
          },
          { id: 'missing', program: 'missing', mode: 'network', available: false, timeoutMs: 3000 },
        ],
      },
    }
  })
  try {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.goto('http://localhost/?page=plugins')
    const section = page.getByLabel('本机命令行', { exact: true })
    await section.getByText('本机命令行 · 1 个可用').click()
    await expect(section).toContainText('/skill trustedcli.count')
    await expect(section).toContainText('只读目录副本，离线')
    await expect(section).toContainText('允许技能引用')
    await expect(section).toContainText('程序版本 2.3.1')
    await expect(section).toContainText('未找到程序 · missing')
    await section.getByText('查看配置示例').click()
    await expect(section.locator('pre')).toContainText('"program": "wc"')
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(host.calls.filter((c) => c.method === 'POST')).toHaveLength(0)
  } finally {
    await host.close()
  }
})
