import { expect, test } from '@playwright/test'
import { localHost } from './local-host.js'

test('消息编辑、重新生成和分支先核对内容，保留原文和未发送草稿', async ({ page }) => {
  const messages = [
    { seq: 1, role: 'user', content: '如何读取配置？' },
    {
      seq: 2,
      role: 'assistant',
      content:
        '## 配置示例\n\n> 先检查路径\n\n~~~js\nconst value = 42\n~~~\n\n|项目|说明|\n|---|---|\n|路径|' +
        '长路径'.repeat(80) +
        '|',
    },
    { seq: 3, role: 'user', content: '后续问题' },
    { seq: 4, role: 'assistant', content: '后续回复' },
  ]
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations/demo')
      return {
        messages,
        events: messages.map((m) => ({
          seq: m.seq,
          type: 'message.created',
          data: { messageSeq: m.seq, role: m.role },
        })),
        task: null,
        lastEventSeq: 4,
        conversationModel: { id: null, model: 'demo', profile: 'demo', destinations: [], modelRouteId: 'demo' },
      }
    if (url === 'conversations/demo/messages') throw Error('NETWORK')
    if (url === 'conversations/demo/audit' || url === 'conversations/demo/requests') return []
  })
  try {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: (s: string) => Reflect.set(window, 'copied', s) },
      }),
    )
    await page.goto('http://localhost/?chat=demo')
    const field = page.getByLabel('发送消息')
    const button = (name: string) => page.getByRole('button', { name, exact: true }).first()
    const sent = () => host.calls.filter((c) => c.url.endsWith('/messages'))
    await expect(button('复制代码')).toBeVisible()
    await button('复制代码').click()
    expect(await page.evaluate(() => Reflect.get(window, 'copied'))).toBe('const value = 42')
    await field.fill('草稿')
    await button('编辑消息').click()
    await page.getByLabel('消息内容').fill('改写问题')
    await page.keyboard.press('Escape')
    await expect(button('编辑消息')).toBeFocused()
    await expect(field).toHaveValue('草稿')
    await button('编辑消息').click()
    await page.getByLabel('消息内容').fill('改写问题')
    await button('放入输入框').click()
    await expect(field).toHaveValue('改写问题')
    await expect(page.locator('.user p').first()).toHaveText(messages[0]!.content)
    await button('重新生成').click()
    await expect(page.getByLabel('消息内容')).toHaveValue(/如何读取配置/)
    expect(sent()).toHaveLength(0)
    await page.getByLabel('消息内容').fill('/stop')
    await expect(button('确认发送')).toBeDisabled()
    await page.getByLabel('消息内容').fill('请重新回答如何读取配置')
    await button('确认发送').click()
    await expect.poll(() => sent().length).toBe(1)
    await expect(field).toHaveValue('改写问题')
    await page.setViewportSize({ width: 320, height: 640 })
    await page.getByRole('group', { name: '回复操作' }).first().getByRole('button', { name: '从这里分支' }).click()
    await expect(page.getByLabel('消息内容')).toHaveValue(/配置示例/)
    await expect(page.getByLabel('消息内容')).not.toHaveValue(/后续问题/)
    await button('打开新对话').click()
    await expect(field).toHaveValue(/配置示例/)
    await expect(page).toHaveURL('http://localhost/')
    expect(sent()).toHaveLength(1)
    await page.goBack()
    await expect(field).toHaveValue('改写问题')
    await expect(button('复制代码')).toBeVisible()
    expect(await page.locator('article').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  } finally {
    await host.close()
  }
})

test('Codex 仅在最新消息显示原生分支，重新生成不清空草稿，命令可分组展开', async ({ page }) => {
  const id = crypto.randomUUID()
  const agent = {
    id,
    title: '检查项目',
    path: '',
    status: 'idle',
    model: 'mock',
    updated: 1000,
    waiting: false,
    revision: 1,
    canResume: true,
    approvals: [],
    entries: [
      { id: 'user', kind: 'user', title: '', text: '检查项目' },
      { id: 'build', kind: 'command', title: 'build', text: 'ok', status: '退出码 0' },
      { id: 'lint', kind: 'command', title: 'lint', text: 'ok', status: '退出码 0' },
      { id: 'reply', kind: 'answer', title: '', text: '已检查' },
    ],
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/poll' || url === 'agent/send') return agent
    if (url === 'agent/models') return { provider: 'mock', models: [] }
    if (url === 'agent/fork') throw Error('NETWORK')
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.locator('.tool-group > summary').click()
    const batch = page.locator('.tool-batch > summary')
    await expect(batch).toContainText('执行命令 · 2 次')
    await batch.click()
    await expect(page.locator('.tool-row').nth(1)).toBeVisible()
    await page.locator('.tool-row > summary').nth(1).click()
    await button('查看此调用的链路').click()
    await page.locator('.tool-batch').evaluate((el) => el.removeAttribute('open'))
    await page.getByRole('button', { name: /定位到第.*轮对话/ }).click()
    await expect(page.locator('.tool-row > summary').nth(1)).toBeFocused()
    await expect(button('从这里分支')).toHaveCount(1)
    const input = page.getByLabel('发送消息')
    await input.fill('保留这个草稿')
    await expect(button('从这里分支')).toHaveCount(0)
    await button('重新生成').click()
    await button('确认发送').click()
    await expect.poll(() => host.calls.filter((c) => c.url === 'agent/send').length).toBe(1)
    await expect(input).toHaveValue('保留这个草稿')
    await input.clear()
    await button('从这里分支').click()
    await expect(page.getByRole('dialog', { name: '从这里分支' })).toContainText('共用项目文件')
    expect(host.calls.some((c) => c.url === 'agent/fork')).toBe(false)
    await button('创建分支').click()
    await expect.poll(() => host.calls.filter((c) => c.url === 'agent/fork').length).toBe(1)
  } finally {
    await host.close()
  }
})
