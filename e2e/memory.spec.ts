import { test, expect, type Page } from '@playwright/test'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { personalBytes, previewImports } from '../packages/contracts/personal.js'
import type { WorkspaceRequest } from '../packages/contracts/index.js'

async function withLibrary(page: Page, run: (request: (input: WorkspaceRequest) => Promise<unknown>) => Promise<void>) {
  // Run against the real host and an isolated encrypted database. Only the
  // native IPC bridge and presence of a CLI are simulated, with no model.
  const modulePath = '../apps/desktop/dist/host.js'
  const { openHost } = await import(modulePath)
  const dir = await mkdtemp(join(tmpdir(), 'aria-memory-smoke-'))
  const host = await openHost(dir, 'plugins', '2'.repeat(64), randomBytes(32))
  const errors: string[] = []
  const sent: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await page.exposeFunction('invokeLocal', async (_: string, { payload }: { payload: WorkspaceRequest }) => {
      if (!payload) return { error: 'INVALID_MESSAGE' }
      if (payload.url === 'agent/list') return { data: { available: true, items: [] } }
      if (payload.url === 'agent/send' || payload.url === 'personal/similarity') sent.push(payload.url)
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
      return route.fulfill({ path: join('apps/web/dist', path === '/' ? 'index.html' : path) })
    })
    await run(host.request)
    expect(sent).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await page.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('自动记忆需明确开启，窄窗可预览并暂停本次记忆', async ({ page }) => {
  await withLibrary(page, async (request) => {
    await request({
      assistant: 'main',
      method: 'POST',
      url: 'personal',
      body: { action: 'save', entry: { kind: 'preference', text: '我习惯先看结论', pinned: true } },
    })
    await page.setViewportSize({ width: 360, height: 580 })
    await page.goto('http://localhost/?page=personal')
    const toggle = page.getByRole('switch', { name: '自动记忆' })
    const consent = page.getByRole('dialog', { name: '为工作助手开启自动记忆？' })
    await toggle.click()
    await expect(consent).toBeVisible()
    await expect(consent).toContainText('所选模型')
    expect(await consent.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
    await expect(consent.getByText(/敏感信息/)).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await consent.getByRole('button', { name: '开启自动记忆' }).click()
    await expect(toggle).toBeChecked()
    await page.getByRole('button', { name: '返回对话' }).click()
    await page.getByRole('button', { name: '自动记忆', exact: true }).click()
    const preview = page.getByRole('dialog', { name: '本次个人记忆' })
    await expect(preview).toContainText('我习惯先看结论')
    const allow = preview.getByRole('checkbox', { name: '允许从本条消息自动记忆' })
    await expect(allow).toBeChecked()
    expect(await allow.evaluate((input) => input.clientWidth)).toBeLessThanOrEqual(24)
    await allow.uncheck()
    await preview.getByRole('button', { name: '关闭' }).click()
    await expect(page.getByRole('button', { name: '本次不记', exact: true })).toBeVisible()
  })
})

test('本机记忆读写、导入与相关建议，只在点击后引用', async ({ page }) => {
  await withLibrary(page, async (request) => {
    const library = () => request({ assistant: 'main', method: 'GET', url: 'personal' })
    await page.goto('http://localhost/?page=personal')
    const click = async (name: string) => page.getByRole('button', { name, exact: true }).click()
    await click('新增')
    await page.getByLabel('记忆内容').fill('部署端口是 3211，重启前请先备份')
    await page.getByLabel('记忆标签').fill('项目，运维')
    await click('保存')
    await expect(page.getByText('#运维', { exact: true })).toBeVisible()
    await click('导入')
    const folder = await mkdtemp(join(tmpdir(), 'aria-user-chosen-'))
    try {
      await mkdir(join(folder, 'sub'))
      await writeFile(join(folder, 'sub', 'test.md'), '用户选择的目录')
      await writeFile(join(folder, 'other.pdf'), '不应读取')
      await page.getByLabel('选择文件夹', { exact: true }).setInputFiles(folder)
      await expect(page.getByRole('dialog')).toContainText('sub/test.md')
      await expect(page.getByLabel('预览第 1 段', { exact: true })).toHaveValue('用户选择的目录')
      await expect(page.getByRole('button', { name: '保存 1 条' })).toBeEnabled()
      await click('取消')
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
    await expect.poll(library).toHaveLength(1)
    await expect(page.getByText(/已使用.*条|\/ 10 MB/)).toHaveCount(0)
    await click('导入')
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({
      name: 'notes.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(Array.from({ length: 50 }, (_, i) => '资料编号 ' + i).join('\n\n')),
    })
    await expect(page.getByRole('button', { name: '保存 50 条' })).toBeEnabled()
    await page.getByLabel('预览第 1 段', { exact: true }).fill('会议日程只在下午安排')
    await page.getByLabel('notes.md · 第 2 段', { exact: true }).uncheck()
    await click('保存 49 条')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.reload()
    await expect.poll(library).toHaveLength(50)
    await expect(page.getByText(/已使用.*条|\/ 10 MB/)).toHaveCount(0)
    await page.getByLabel('搜索个人记忆').fill('会议日程')
    await expect(page.getByText('会议日程只在下午安排', { exact: true })).toBeVisible()
    const semantic = page.getByLabel('本次使用混合检索')
    await expect(semantic).not.toBeChecked()
    await semantic.check()
    await expect(page.getByRole('button', { name: '在本机检索' })).toBeEnabled()
    await page.getByLabel('选择记忆 会议日程只在下午安排').check()
    await page.getByLabel('嵌入模型').selectOption('compatible')
    await page.getByLabel('端点').fill('https://example.org/v1/embeddings')
    await page.getByLabel('模型', { exact: true }).fill('example')
    await expect(page.getByRole('button', { name: /确认发送到/ })).toBeDisabled()
    await semantic.uncheck()
    await click('取消选择')
    await click('导入')
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({
      name: 'other.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(['会议日程只在下午安排', ...Array.from({ length: 53 }, (_, i) => '归档 ' + i)].join('\n\n')),
    })
    await expect(page.getByText(/与已有内容重复/)).toBeVisible()
    await expect(page.getByRole('button', { name: '保存 53 条' })).toBeEnabled()
    await page.getByLabel(/other.txt · 第 1 段/).check()
    await click('保存 54 条')
    await page.getByText('发现 1 组相同内容').click()
    await page.getByRole('button', { name: /核对合并/ }).click()
    await page.getByLabel('合并内容').fill('会议日程安排在下午三点')
    await click('确认合并')
    await click('来自 2 处来源')
    const original = page.getByRole('dialog')
    await expect(original).toContainText('notes.md')
    await expect(original).toContainText('other.txt')
    await expect(original).toContainText('会议日程只在下午安排')
    await click('关闭')
    await page.getByLabel('搜索个人记忆').fill('归档')
    await page.getByLabel('选择记忆 归档 0', { exact: true }).check()
    await page.getByLabel('选择记忆 归档 1', { exact: true }).check()
    await click('批量删除')
    await click('确认删除')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect.poll(library).toHaveLength(101)
    await expect(page.getByText(/已使用.*条|\/ 10 MB/)).toHaveCount(0)
    await page.getByLabel('搜索个人记忆').clear()
    await expect(page.getByLabel('搜索个人记忆')).toHaveValue('')
    await click('待办')
    await click('新增')
    await page.getByLabel('记忆内容').fill('复核下周报表')
    await click('保存')
    await click('排进日历')
    await page.getByLabel('系统日历提醒').selectOption('10')
    await expect(page.getByRole('button', { name: '预检空档' })).toBeEnabled()
    await click('关闭')
    await click('完成待办')
    await expect(page.getByRole('button', { name: '重新打开待办' })).toBeEnabled()
    await click('生成周回顾')
    await expect(page.getByLabel('待办周回顾内容')).toHaveValue('近 7 天完成（1）\n· 复核下周报表\n\n待跟进（0）')
    await click('关闭')
    await click('返回对话')
    const box = page.getByLabel('发送消息', { exact: true })
    await page.locator('.workflow-templates summary').click()
    await click('会议准备')
    await expect(box).toHaveValue(/会议主题、时间范围和时长/)
    await box.fill('部署端口怎么改？')
    const suggestions = page.getByRole('group', { name: '相关记忆' })
    await expect(suggestions).toContainText('部署端口')
    expect(page.workers().some((worker) => worker.url().includes('suggestions.worker'))).toBe(true)
    await suggestions.getByRole('button').first().click()
    await expect(page.getByRole('button', { name: '个人记忆', exact: true })).toBeVisible()
    await click('本次全部移除')
    await expect(suggestions).toHaveCount(0)
    await expect(box).toHaveValue('部署端口怎么改？')
    await page.goto('http://localhost/?page=usage')
    await expect(page.locator('.usage-page')).toBeVisible()
    await expect(page.locator('.usage-page')).not.toContainText(/当前记忆|建议展示|点击引用|撤销自动记忆/)
    await expect(await library()).toHaveLength(102)
    await expect(await request({ assistant: 'main', method: 'GET', url: 'usage' })).toMatchObject({
      shown: 1,
      attached: 1,
    })
    for (const [title, count] of [
      ['自动记忆', '已关闭'],
      ['日历调用', '0'],
      ['使用工作流模板', '1'],
    ] as const) {
      await expect(page.getByText(title, { exact: true }).locator('..').locator('dd')).toHaveText(count)
    }
  })
})

test('满额记忆库仍可检索，配额预览与宿主拒绝超额导入', async ({ page }) => {
  test.setTimeout(120000)
  await withLibrary(page, async (request) => {
    const entries = Array.from({ length: 2000 }, (_, i) => ({
      title: '知识库.md · 第 ' + (i + 1) + ' 段',
      text: (i === 0 ? '极光观测地点在山顶' : '归档记录') + i + ' ' + '每周记录当前的产品决策和进度。'.repeat(80),
    }))
    const gap = personalBytes - previewImports([], entries).bytes
    for (const [i, entry] of entries.entries())
      entry.text += 'x'.repeat(Math.floor(gap / entries.length) + Number(i < gap % entries.length))
    const add = (offset: number) =>
      request({
        assistant: 'main',
        method: 'POST',
        url: 'personal',
        body: { action: 'import', entries: entries.slice(offset, offset + 100) },
      })
    for (let i = 0; i < entries.length; i += 100) await add(i)
    await expect(add(0)).rejects.toThrow('PERSONAL_FULL')
    await page.goto('http://localhost/?page=personal')
    await expect(page.getByText(/记忆空间已满/)).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.memory-row')).toHaveCount(40)
    await page.getByLabel('搜索个人记忆').fill('极光观测')
    await expect(page.locator('.memory-row')).toHaveCount(1)
    await expect(page.locator('.memory-row')).toContainText('山顶')
    await page.getByRole('button', { name: '导入', exact: true }).click()
    await page
      .getByLabel('选择文件', { exact: true })
      .setInputFiles({ name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('新资料') })
    await expect(page.getByRole('button', { name: '保存 1 条' })).toBeDisabled()
    await expect(page.getByRole('dialog')).toContainText('超过记忆配额')
    await expect(page.getByRole('dialog')).not.toContainText(/导入后.*条|MB/)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '返回对话' }).click()
    await page.getByLabel('发送消息', { exact: true }).fill('极光观测地点在哪里？')
    await expect(page.getByRole('group', { name: '相关记忆' })).toContainText('山顶', { timeout: 15000 })
    expect(page.workers().some((worker) => worker.url().includes('suggestions.worker'))).toBe(true)
  })
})
