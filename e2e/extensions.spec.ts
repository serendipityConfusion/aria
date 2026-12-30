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
    await center.getByText('统计字符新版 · 已停用 · v2').click()
    await center.getByText(/回退至 v1/).click()
    await expect(center).toContainText('统计字符 · 已停用')
    expect(await center.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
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
    await center.getByText('导入与导出').click()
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
    await center.getByText('导入与导出').click()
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
  const host = await localHost(page, ({ url, method }) => {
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
    await expect(center.getByRole('textbox')).toHaveCount(2)
    await expect(center.getByRole('combobox')).toHaveCount(0)
    await expect(center.getByLabel(/Bearer Token/)).toBeHidden()
    await expect(button('测试连接')).toHaveCount(0)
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
    await save.click()
    await expect(center.getByText('文档 · 已停用')).toBeVisible()
    expect(posts()).toHaveLength(1)
    expect(posts()[0]?.body).toMatchObject({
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
    expect(posts()).toHaveLength(1)
    await page.goBack()
    await expect(button('添加服务')).toBeVisible()
  } finally {
    await host.close()
  }
})
