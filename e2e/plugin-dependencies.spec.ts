import { test, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { localHost } from './local-host.js'

test('本机插件预览、取消与启停按助手重新诊断，不执行工具或发起模型请求', async ({ page }) => {
  let file = 'quote'
  const host = await localHost(page, async (payload, forward) => {
    if (payload.url === 'library/preview') {
      payload.body = {
        raw: await readFile(
          'apps/desktop/examples/' + (file === 'local-cli' ? '' : 'dependencies/') + file + '.json',
          'utf8',
        ),
      }
    }
    return forward()
  })
  try {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.goto('http://localhost/?page=plugins')
    const install = page.getByRole('region', { name: '从本机安装' })
    const choose = install.getByRole('button', { name: '选择插件包' })
    const preview = install.getByRole('group', { name: '本机依赖诊断' })
    const installed = page.getByRole('region', { name: '已安装扩展' })
    await choose.click()
    await expect(preview).toContainText('缺少插件或工具')
    await expect(preview).toContainText('可选，跳过此工具')
    await expect(preview).toContainText('必需，此技能不可用')
    await install.getByRole('button', { name: '取消' }).click()
    await expect(installed).toHaveCount(0)
    await choose.click()
    await install.getByRole('button', { name: '确认安装' }).click()
    await expect(installed).toContainText('缺少插件或工具')
    file = 'estimate'
    await choose.click()
    await expect(preview).toContainText('导出工具 · rates.multiply')
    await expect(install).toContainText('0 个技能')
    await expect(install).toContainText('工具与权限')
    await install.getByRole('button', { name: '确认安装' }).click()
    await expect(installed).toContainText('提供方未启用')
    const provider = installed.locator('.release').filter({ hasText: '导出工具' })
    await provider.getByRole('button', { name: '启用此版' }).click()
    await expect(installed).toContainText('已匹配，调用前逐次确认')
    await expect(installed).not.toContainText('此技能不可用')
    expect(await installed.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.reload()
    await expect(installed).toContainText('已匹配')
    await page.goto('http://localhost/?assistant=life&page=plugins')
    await expect(installed).toContainText('提供方未启用')
    file = 'local-cli'
    await choose.click()
    await expect(install).toContainText('git diff --no-index')
    await expect(install).toContainText('jq -S .')
    await expect(install).toContainText('逐次确认')
    await install.getByRole('button', { name: '取消' }).click()
    expect(host.calls.filter((c) => c.method === 'POST' && !c.url.startsWith('library')).map((c) => c.url)).toEqual([])
  } finally {
    await host.close()
  }
})
