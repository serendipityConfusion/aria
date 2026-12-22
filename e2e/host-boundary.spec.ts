import { expect, test } from '@playwright/test'
import { join } from 'node:path'

for (const desktop of [true, false]) {
  test(
    desktop ? '桌面桥接缺失时停止启动，不向 Web 请求' : '浏览器忽略旧桌面标记，始终通过 HTTP 读取会话',
    async ({ page }) => {
      const calls: string[] = []
      await page.route('http://localhost/**', (route) => {
        const path = new URL(route.request().url()).pathname
        if (path.startsWith('/api/')) {
          calls.push(path)
          return route.fulfill({ status: 503, json: { code: 'REQUEST_ERROR' } })
        }
        const dir = desktop ? 'apps/desktop/frontend/dist' : 'apps/web/dist'
        return route.fulfill({ path: join(dir, path === '/' ? 'index.html' : path.replace(/^\/assistant\//, '')) })
      })
      if (!desktop)
        await page.addInitScript(() =>
          Object.assign(window, {
            __ARIA_LOCAL_CORE__: true,
            __TAURI__: {
              core: {
                invoke: () => {
                  throw Error('意外调用桌面端')
                },
              },
            },
          }),
        )
      await page.goto('http://localhost/')
      await expect(page.getByRole('button', { name: '重新连接' })).toBeVisible()
      expect(calls).toEqual(desktop ? [] : ['/api/session'])
      if (desktop) await expect(page.locator('body')).toContainText('本机助手未启动')
    },
  )
}

for (const [code, hint] of [
  ['CONNECTION_FAILED', '无法连接远端工作区'],
  ['WORKSPACE_EXPIRED', '登录已失效'],
  ['WORKSPACE_CHANGED', '工作区已切换'],
] as const) {
  test('远端工作区失败时保留身份和退出入口，禁止回落本机 · ' + code, async ({ page }) => {
    const calls: { url: string; workspaceId?: string; method: string }[] = []
    const remote = { id: 'workspace-1', username: 'alice', origin: 'https://example.invalid' }
    await page.exposeFunction('requestFixture', (_: string, { payload }: { payload: (typeof calls)[number] }) => {
      calls.push(payload)
      return payload.url === 'workspace' ? { data: { remote } } : { error: code }
    })
    await page.addInitScript(() => {
      Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, 'requestFixture') } } })
    })
    await page.route('http://localhost/**', (route) => {
      const path = new URL(route.request().url()).pathname
      return route.fulfill({
        path: join('apps/desktop/frontend/dist', path === '/' ? 'index.html' : path.replace(/^\/assistant\//, '')),
      })
    })
    await page.goto('http://localhost/')
    await expect(page.getByRole('alert')).toContainText(hint)
    await expect(page.getByText('远端工作区 · alice')).toBeVisible()
    await expect(page.getByRole('button', { name: '退出登录并返回本机' })).toBeEnabled()
    await expect(page.getByLabel('发送消息')).toHaveCount(0)
    expect(calls.map(({ url, workspaceId, method }) => [method, url, workspaceId])).toEqual([
      ['GET', 'workspace', undefined],
      ['GET', 'session', remote.id],
    ])
  })
}
