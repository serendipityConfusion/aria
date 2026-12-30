import { test, expect } from '@playwright/test'
import { localHost } from './local-host.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'

test('本机创建并调试插件，作者签名、源码核对、技能开关、撤销信任与清理', async ({ page }) => {
  const host = await localHost(page)
  const dir = await mkdtemp(join(tmpdir(), 'aria-p3-'))
  const registry = '../apps/registry/dist/service.js'
  const { createRegistry } = await import(registry)
  const { app, publicKey } = await createRegistry(join(dir, 'registry'), 'test-only')
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const cli = (...args: string[]) =>
      promisify(execFile)(process.execPath, ['apps/registry/dist/plugin.js', ...args], {
        env: {
          PATH: process.env.PATH,
          ARIA_REGISTRY_URL: origin,
          ARIA_REGISTRY_PUBLIC_KEY: publicKey,
          ARIA_REGISTRY_WRITE_TOKEN: 'test-only',
        },
      })
    await page.setViewportSize({ width: 375, height: 800 })
    await page.goto('http://localhost/?page=plugins')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.getByText('插件开发 · 创建与调试').click()
    await button('创建草稿').click()
    await expect(page.getByLabel('插件源码')).toHaveValue(/schemaVersion/)
    await button('检查清单与契约').click()
    await page.getByLabel('测试参数 JSON').fill('{"text":"三二一"}')
    await button('隔离运行 counter.count').click()
    await expect(page.getByLabel('调试日志')).toContainText('"count":3')
    const download = page.waitForEvent('download')
    await button('导出插件包').click()
    const file = join(dir, 'counter.json')
    await (await download).saveAs(file)
    const key = join(dir, 'author.pem'),
      signed = join(dir, 'signed.json')
    await cli('keygen', key)
    await cli('sign', file, signed, key, '示例作者', '文字', '计数')
    await cli('publish', signed)
    await button('资源中心').click()
    await page.getByLabel('资源中心地址').fill(origin)
    await page.getByLabel('Ed25519 签名公钥').fill(publicKey)
    await button('验证并连接').click()
    await page.getByLabel('搜索资源').fill('计数')
    await button('验签并查看源码').click()
    const review = page.getByLabel('核对签名包')
    await expect(review).toContainText('示例作者')
    await review.getByText('scripts/count.js', { exact: true }).click()
    await expect(review).toContainText('function run')
    await expect(button('确认安装，暂不启用')).toBeDisabled()
    await review.getByRole('checkbox').check()
    await button('确认安装，暂不启用').click()
    await button('启用此版').click()
    await expect(button('停用')).toBeVisible()
    await button('已安装插件').click()
    await page.getByText('版本与卸载').click()
    const skill = page.getByRole('checkbox', { name: 'counter', exact: true })
    await skill.click()
    await expect(skill).not.toBeChecked()
    await expect(page.getByText('已保存当前助手的技能设置。')).toBeVisible()
    await host.restart()
    await page.reload()
    await page.getByText('版本与卸载').click()
    await expect(skill).not.toBeChecked()
    await button('资源中心').click()
    await page.getByText('可信发布者 · 1').click()
    await page.locator('summary').filter({ hasText: '示例作者' }).click()
    await button('确认撤销信任').click()
    await expect(button('验签并查看源码')).toBeVisible()
    await button('已安装插件').click()
    await page.getByText('版本与卸载').click()
    await button('清理所有版本').click()
    await button('确认删除 counter').click()
    await expect(page.getByLabel('已安装扩展')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  } finally {
    await app.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
})
