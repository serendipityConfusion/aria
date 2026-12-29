import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'

test('首次连接从空工作区到首个任务，测试失败可重试，重启保留默认模型与历史', async ({ page }) => {
  const host = await localHost(page)
  const requests: string[] = []
  const draft = '请概括一下今天的计划'
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  try {
    await page.setViewportSize({ width: 375, height: 700 })
    await page.exposeFunction(
      'modelFixture',
      (p: { baseUrl: string; model: string }, body: { tools?: { function: { name: string } }[] }) => {
        expect(p.baseUrl).toBe('https://mock.example.test/v1')
        expect(p.model).toBe('sample')
        requests.push(JSON.stringify(body))
        if (!body.tools)
          return requests.length === 1 ? {} : { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }
        const intent = body.tools[0]?.function.name === 'aria_intent'
        const fn = {
          name: intent ? 'aria_intent' : 'aria_finish',
          arguments: JSON.stringify(intent ? { keywords: [], relation: 'new' } : { text: '首个任务完成' }),
        }
        return {
          choices: [
            { finish_reason: 'tool_calls', message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] } },
          ],
        }
      },
    )
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const start = Date.now()
    await page.goto('http://localhost/')
    const input = page.getByLabel('发送消息')
    await input.fill(draft)
    const ready = Date.now() - start
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(button('发送')).toBeDisabled()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await button('连接模型').focus()
    await page.keyboard.press('Enter')
    await button('新增模型').click()
    await page.getByLabel('提供方名称').fill('示例服务')
    await page.getByLabel('API 根地址').fill('https://mock.example.test/v1/chat/completions')
    await page.getByRole('button', { name: /使用 .*mock.example.test/ }).click()
    await page.getByLabel('默认模型', { exact: true }).fill('sample')
    await page.getByLabel('API Key', { exact: true }).fill('fixture-only')
    await button('保存到本地').click()
    const manager = page.locator('.model-manager')
    await expect(manager).toContainText('请先核对服务地址')
    expect(requests).toHaveLength(0)
    await button('本机测试 示例服务').click()
    await expect(manager.getByRole('alert')).toBeVisible()
    await button('本机测试 示例服务').click()
    await expect(manager).toContainText('选择刚测试的模型')
    await button('设置新对话默认模型').click()
    const dialog = page.getByRole('dialog', { name: '设置新对话默认模型' })
    await dialog.locator('[data-model="sample"]').click()
    await button('设为新对话默认').click()
    await expect(dialog).not.toBeVisible()
    await expect(manager).toContainText('要继续当前草稿')
    await button('本机使用 示例服务').click()
    await button('选用模型').click()
    await expect(input).toHaveValue(draft)
    await expect(button('选择会话模型')).toContainText('sample')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request).toContain('请回复 OK')
      expect(request).not.toContain(draft)
    }
    const sent = Date.now()
    await button('发送').click()
    await expect(page.locator('.answer')).toContainText('首个任务完成')
    const response = Date.now() - sent
    const count = requests.length
    await host.restart(async (dir) => {
      // The browser fixture uses the Node host without the native process lock.
      await writeFile(join(dir, 'runtime.lock'), '')
      const root = await mkdtemp(join(tmpdir(), 'aria-drill-'))
      const snapshot = join(root, 'snapshot')
      const version = JSON.parse(await readFile('apps/desktop/src-tauri/tauri.conf.json', 'utf8')).version
      const run = (...args: string[]) => promisify(execFile)('python3', ['apps/desktop/workspace_snapshot.py', ...args])
      try {
        await run('backup', dir, snapshot, '--version', version)
        await run('verify', snapshot)
        await rename(dir, join(root, 'original'))
        await run('restore', snapshot, dir)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
    const restart = Date.now()
    await page.reload()
    await expect(page.locator('.answer')).toContainText('首个任务完成')
    const replay = Date.now() - restart
    console.log('首次输入、模拟回复、恢复后回放（毫秒）', ready, response, replay)
    await page.goto('http://localhost/')
    await expect(button('选择会话模型')).toContainText('sample')
    expect(requests).toHaveLength(count)
  } finally {
    await host.close()
  }
})
