import { test, expect } from '@playwright/test'
import { localHost } from './local-host.js'
test('扩展导入不启动程序，脚本可编辑、停用、回退和删除', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.setViewportSize({ width: 320, height: 720 })
    await page.goto('http://localhost/?page=plugins')
    const center = page.getByLabel('自定义扩展', { exact: true })
    await page.getByRole('button', { name: 'MCP', exact: true }).click()
    await page.getByRole('button', { name: '高级管理' }).click()
    await center.getByText('导入与导出').click()
    await center.getByLabel('扩展 JSON').fill(
      JSON.stringify({
        mcpServers: { demo: { command: 'no-such-program' }, remote: { url: 'https://example.org/mcp' } },
      }),
    )
    await center.getByText('预览配置').click()
    await center.getByText('确认导入 2 项').click()
    await expect(center).toContainText('demo · 已停用')
    await center.getByText('模板中心').click()
    await center.getByText('统计字符', { exact: true }).click()
    await center.getByText('保存扩展').click()
    await center.getByText('统计字符 · 已停用 · v1').click()
    await center.getByRole('button', { name: '启用', exact: true }).click()
    await expect(center).toContainText('统计字符 · 已启用')
    await center.getByText('编辑与检查', { exact: true }).filter({ visible: true }).click()
    await center.getByLabel('扩展名称').fill('统计字符新版')
    await center.getByText('保存扩展').click()
    await expect(center.getByText('统计字符新版 · 已停用 · v2')).toBeVisible()
    // Closing the editor leaves the source row expanded.
    await expect(center.getByText(/回退至 v1/)).toBeVisible()
    await center.getByText(/回退至 v1/).click()
    await expect(center).toContainText('统计字符 · 已停用')
    expect(await center.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await center.getByRole('button', { name: '删除', exact: true }).click()
    await expect(page.getByRole('alertdialog', { name: '删除扩展？' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(center.getByRole('button', { name: '删除', exact: true })).toBeFocused()
    await center.getByRole('button', { name: '删除', exact: true }).click()
    await center.getByText('确认删除 统计字符').click()
    await expect(center.getByText(/统计字符 · 已停用/)).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('Markdown 技能可直接保存，同名导入需要确认且可以回退', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.goto('http://localhost/?page=plugins')
    const center = page.getByLabel('自定义扩展', { exact: true })
    await page.getByRole('button', { name: 'MCP', exact: true }).click()
    await page.getByRole('button', { name: '高级管理' }).click()
    await center.getByText('导入与导出').click()
    await center.getByLabel('选择扩展文件').setInputFiles({
      name: 'SKILL.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('---\nname: 整理计划\n---\n整理为清单'),
    })
    await expect(center.getByLabel('扩展名称')).toHaveValue('整理计划')
    await center.getByText('保存扩展').click()
    await center.getByText('整理计划 · 已停用 · v1').click()
    await center.getByRole('button', { name: '启用', exact: true }).click()
    await expect(center).toContainText('整理计划 · 已启用')
    await expect(center.getByLabel('扩展 JSON')).toBeVisible()
    await center.getByLabel('扩展 JSON').fill(
      JSON.stringify({
        format: 'aria.extensions.v1',
        items: [{ name: '整理计划', kind: 'skill', instructions: '归纳重点' }],
      }),
    )
    await center.getByText('预览配置').click()
    const confirm = center.getByText('确认导入 1 项')
    await expect(confirm).toBeDisabled()
    await center.getByLabel(/更新同名扩展/).check()
    await confirm.click()
    await expect(center).toContainText('整理计划 · 已停用 · v2')
    await center.getByText(/回退至 v1/).click()
    await expect(center).toContainText('整理为清单')
  } finally {
    await host.close()
  }
})

test('可导入示例包，导出时仅保留配置并排除凭据', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.goto('http://localhost/?page=plugins')
    const center = page.getByLabel('自定义扩展', { exact: true })
    await page.getByRole('button', { name: 'MCP', exact: true }).click()
    await page.getByRole('button', { name: '高级管理' }).click()
    await center.getByText('导入与导出').click()
    await center.getByLabel('选择扩展文件').setInputFiles('apps/desktop/examples/extensions/writing.json')
    await center.getByText('确认导入 2 项').click()
    await expect(center).toContainText('统计文本行数 · 已停用')
    await center.getByText('添加扩展').click()
    await center.getByLabel('扩展类型').selectOption('post')
    await center.getByLabel('扩展名称').fill('示例 API')
    await center.getByLabel(/服务地址/).fill('https://example.org/demo')
    await center.getByLabel(/Bearer Token/).fill('private-test-token')
    await center.getByText('保存扩展').click()
    await expect(center).toContainText('示例 API · 已停用')
    await expect(center.getByText('导出扩展包')).toBeVisible()
    const ready = page.waitForEvent('download')
    await center.getByText('导出扩展包').click()
    const download = await ready
    const stream = await download.createReadStream()
    let data = ''
    for await (const part of stream) data += part.toString()
    expect(data).not.toContain('private-test-token')
    expect(data).not.toContain('secretKeys')
    const bundle = JSON.parse(data)
    expect(bundle.items).toHaveLength(3)
    expect(bundle.items[2]).toMatchObject({ kind: 'post', target: 'https://example.org/demo' })
  } finally {
    await host.close()
  }
})

test('MCP 首次接入只显示网址流程，换地址重新授权，高级管理可独立访问', async ({ page }) => {
  const host = await localHost(page, ({ url, method, body }) => {
    if (url === 'extensions' && method === 'POST' && (body as { action: string }).action === 'probe')
      return {
        revision: 0,
        items: [],
        logs: [{ operation: '检查连接', time: 1, ms: 1, name: '文档', status: '已发现 1 个工具' }],
      }
    if (url === 'extensions' && method === 'POST')
      return {
        revision: 1,
        items: [
          {
            name: '文档',
            kind: 'mcp',
            key: 'test',
            target: 'https://example.org/mcp',
            args: [],
            keywords: [],
            instructions: '',
            enabled: false,
            secretKeys: [],
            tools: [{ name: 'search', description: '搜索文档', schema: {} }],
            disabled: [],
            version: 1,
          },
        ],
        logs: [],
      }
  })
  try {
    await page.setViewportSize({ width: 320, height: 720 })
    await page.goto('http://localhost/?page=plugins&tab=mcp')
    const center = page.getByRole('region', { name: 'MCP 服务' })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await expect(center.getByRole('button')).toHaveCount(2)
    await expect(center.getByText('模板中心')).toHaveCount(0)
    await button('添加服务').click()
    await expect(page.getByRole('dialog', { name: '添加 MCP 服务' })).toBeVisible()
    await expect(center.getByRole('textbox')).toHaveCount(2)
    await expect(center.getByRole('combobox')).toHaveCount(0)
    await expect(center.getByLabel(/Bearer Token/)).toBeHidden()
    await expect(button('测试连接')).toBeDisabled()
    await center.getByLabel('服务名称').fill('文档')
    const address = center.getByLabel(/服务地址/)
    await address.fill('https://example.com/mcp')
    const save = button('连接并保存')
    await expect(save).toBeDisabled()
    await center.getByText('身份验证（可选）').click()
    await center.getByLabel(/Bearer Token/).fill('sample')
    const trust = center.getByLabel(/允许连接此服务/)
    await trust.check()
    await expect(save).toBeEnabled()
    await address.fill('https://example.org/mcp')
    await expect(trust).not.toBeChecked()
    await expect(center.getByLabel(/Bearer Token/)).toHaveValue('')
    await expect(save).toBeDisabled()
    await trust.check()
    expect(await center.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    const posts = () => host.calls.filter((c) => c.url === 'extensions' && c.method === 'POST')
    expect(posts()).toHaveLength(0)
    await button('测试连接').click()
    await expect(center.getByText('已发现 1 个工具')).toBeVisible()
    await expect(address).toHaveValue('https://example.org/mcp')
    expect(posts()[0]?.body).toMatchObject({ action: 'probe', confirm: true })
    await save.click()
    await expect(center.getByText('文档 · 已停用')).toBeVisible()
    expect(posts()).toHaveLength(2)
    expect(posts()[1]?.body).toMatchObject({
      action: 'save',
      confirm: true,
      config: { kind: 'mcp', name: '文档', target: 'https://example.org/mcp' },
    })
    await button('高级管理').click()
    await expect(page).toHaveURL(/tab=extensions/)
    await page.reload()
    await button('添加本机 MCP').click()
    await expect(page.getByLabel('扩展类型')).toHaveValue('stdio')
    await expect(page.getByText(/本机程序不在沙箱内/)).toBeVisible()
    await page.getByLabel('扩展名称').fill('本机文档')
    await page.getByLabel('程序路径或命令名').fill('docs-mcp')
    const env = page.getByLabel(/环境变量 JSON/)
    await env.fill('{"DOCS_MODE":"test"}')
    const start = page.getByLabel(/允许立即启动程序/)
    await start.check()
    await expect(button('测试连接')).toBeEnabled()
    await page.getByLabel(/固定参数/).fill('--local')
    await expect(env).toHaveValue('')
    await expect(start).not.toBeChecked()
    await expect(button('测试连接')).toBeDisabled()
    await expect(save).toBeDisabled()
    expect(posts()).toHaveLength(2)
    await page.goBack()
    await expect(button('添加服务')).toBeVisible()
  } finally {
    await host.close()
  }
})

test('MCP 首页支持文件和粘贴预览，CLI 试运行修改参数后重新确认', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.setViewportSize({ width: 320, height: 720 })
    await page.goto('http://localhost/?page=plugins&tab=mcp')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.getByText('粘贴或导入 MCP JSON').click()
    await page
      .getByLabel('扩展 JSON')
      .fill(JSON.stringify({ mcpServers: { test: { command: 'demo', env: { KEY: 'test' } } } }))
    await button('预览配置').click()
    await expect(page.getByRole('alert')).toContainText('移除')
    await page.getByLabel('选择扩展文件').setInputFiles({
      name: 'large.json',
      mimeType: 'application/json',
      buffer: Buffer.alloc(350001),
    })
    await expect(page.getByRole('alert')).toContainText('350,000 字节')
    await page.getByLabel('选择扩展文件').setInputFiles({
      name: 'demo.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ mcpServers: { docs: { url: 'https://example.org/mcp' } } })),
    })
    await expect(button('确认导入 1 项')).toBeVisible()
    expect(host.calls.filter((c) => c.url === 'extensions' && c.method === 'POST')).toHaveLength(0)
    await button('确认导入 1 项').click()
    await expect(page.getByText('docs · 已停用')).toBeVisible()
    await button('高级管理').click()
    await button('添加 CLI').click()
    await page.getByLabel('扩展名称').fill('测试程序')
    await page.getByLabel('程序路径或命令名').fill('/bin/cat')
    await button('使用文本参数模板').click()
    await page.getByText('试运行 CLI', { exact: true }).click()
    const trust = page.getByLabel('允许本次运行此程序')
    await trust.check()
    await page.getByLabel(/测试输入 · JSON/).fill('{"text":"test"}')
    await expect(button('运行测试')).toBeDisabled()
    await trust.check()
    await button('运行测试').click()
    await expect(page.getByRole('dialog', { name: '添加扩展' }).getByRole('status')).toContainText(
      '运行成功 · 标准输出',
    )
    await expect(trust).not.toBeChecked()
    expect(await page.locator('.ext-center').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('取消编辑').click()
    await expect(page.getByText(/测试程序 · 已停用/)).toHaveCount(0)
    await button('添加 CLI').click()
    await page.getByLabel('扩展名称').fill('同名')
    await page.getByLabel('程序路径或命令名').fill('/bin/cat')
    await button('保存扩展').click()
    await expect(page.getByText(/同名 · 已停用/)).toBeVisible()
    await button('返回 MCP').click()
    await page.getByText('粘贴或导入 MCP JSON').click()
    await page.getByLabel('扩展 JSON').fill(JSON.stringify({ mcpServers: { 同名: { command: 'demo' } } }))
    await button('预览配置').click()
    await expect(page.getByRole('alert')).toContainText('同名的其他类型')
    await expect(button('确认导入 1 项')).toBeDisabled()
  } finally {
    await host.close()
  }
})
