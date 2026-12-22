import { test, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { localHost } from './local-host.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { personalBytes, previewImports } from '../packages/contracts/personal.js'
import type {
  WorkspaceRequest,
  CodexSnapshot,
  ChatSnapshot,
  PersonalItem,
  UsageCounts,
} from '../packages/contracts/index.js'

async function withLibrary(page: Page, run: (request: (input: WorkspaceRequest) => Promise<unknown>) => Promise<void>) {
  // Run against the real host and an isolated encrypted database. Only the
  // native IPC bridge is simulated. No CLI or model is configured.
  const host = await localHost(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await run(host.request)
    expect(
      host.calls
        .filter(({ url }) =>
          ['agent/send', 'agent/create', 'agent/models', 'personal/similarity', 'personal/recall'].includes(url),
        )
        .map((c) => c.url),
    ).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await host.close()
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
    const suggestions = page.getByRole('group', { name: '相关记忆' })
    const usage = () => request({ assistant: 'main', method: 'GET', url: 'usage' })
    await page.locator('.workflow-templates summary').click()
    await click('会议准备')
    await expect(box).toHaveValue(/会议主题、时间范围和时长/)
    // Wait for the template's own suggestion before replacing the draft.
    await expect(suggestions).toContainText('会议日程安排在下午三点')
    await expect.poll(usage).toMatchObject({ shown: 1, attached: 0 })
    await box.fill('部署端口怎么改？')
    await expect(suggestions).toContainText('部署端口')
    await expect.poll(usage).toMatchObject({ shown: 2, attached: 0 })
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
    await expect.poll(usage).toMatchObject({ shown: 2, attached: 1 })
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

test('直连与 Codex 本机、独立、网关共用词法建议，按助手隔离且只引用一次', async ({ page }) => {
  const previous = '旧对话里的部署端口调整要求 PRIVATE_HANDOFF'
  const gateway = {
    id: 'gw',
    name: '测试网关',
    baseUrl: 'https://gateway.invalid/v1',
    model: 'sample',
    effort: 'high',
    format: 'openai-responses' as const,
  }
  const agents = ['本机 Codex', '独立 Codex', '测试网关'].map((title, index): CodexSnapshot => ({
    id: randomUUID(),
    title,
    path: '/tmp/mock',
    scratch: true,
    updated: 1,
    profile: index === 1 ? 'aria' : 'local',
    settings: { model: 'sample', effort: 'high', disabled: [], ...(index === 2 && { gateway }) },
    model: 'sample',
    status: 'idle',
    revision: 1,
    waiting: false,
    approvals: [],
    entries: [{ id: 'old', kind: 'user', title: '', text: previous }],
    runId: '',
    truncated: false,
  }))
  // The encrypted library and counters run in the real, CLI-free host. Fake only the
  // available model and agent sessions, and stop each send at the native IPC boundary.
  const external: string[] = []
  await page.context().route('**/*', (route) => {
    external.push(new URL(route.request().url()).origin)
    return route.abort()
  })
  let available = false
  const host = await localHost(page, async ({ url, body }, forward) => {
    if (/^conversations\/[^/]+$/.test(url)) {
      const snapshot = (await forward()) as ChatSnapshot
      return {
        ...snapshot,
        messages: [{ seq: 1, role: 'user', time: '', content: previous }],
        events: [{ seq: 1, type: 'message.created', time: '', data: { messageSeq: 1 } }],
        lastEventSeq: 1,
        conversationModel: { ...snapshot.conversationModel, profile: 'demo' },
      }
    }
    if (url === 'agent/list' && available) return { available, items: agents }
    if (url === 'agent/poll' || url === 'agent/send') {
      const { id, revision } = body as { id: string; revision: number }
      const agent = agents.find((s) => s.id === id)
      if (!agent) throw Error('NOT_FOUND')
      return url === 'agent/poll' && revision === agent.revision ? null : agent
    }
    if (url.endsWith('/messages')) return null
    return forward()
  })
  try {
    const save = (assistant: string, text: string): Promise<PersonalItem[]> =>
      host.request({
        assistant,
        method: 'POST',
        url: 'personal',
        body: { action: 'save', entry: { kind: 'memory', text, pinned: false } },
      })
    const main = ['部署端口调整前先备份', '部署端口默认值为 3211']
    const life = ['家中部署端口调整前检查路由器']
    for (const text of main) await save('main', text)
    const muted = '部署端口调整前核对旧配置'
    const library = {
      main: await save('main', muted),
      life: await save('life', life[0]!),
    }
    const { conversationId } = await host.request({ assistant: 'main', method: 'POST', url: 'conversations', body: {} })
    const mutedId = library.main.find((item) => item.text === muted)!.id
    for (const conversation of [conversationId, ...agents.map((s) => s.id)]) {
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'personal/mute',
        body: { conversation, id: mutedId, muted: true },
      })
    }
    const draft = '部署端口调整前要做什么？'
    const box = page.locator('.composer textarea')
    const suggestions = page.getByRole('group', { name: '相关记忆' }).getByRole('button')
    const isSend = (c: WorkspaceRequest) => c.url === 'agent/send' || c.url.endsWith('/messages')
    const sends = () => host.calls.filter(isSend)
    async function check(assistant: keyof typeof library, expected: string[], agent?: CodexSnapshot) {
      const read = (url: string) => host.request({ assistant, method: 'GET', url })
      const items = library[assistant]
      const { id, version } = items.find((item) => item.text === expected[0])!
      const usage = (await read('usage')) as UsageCounts
      const before = sends().length
      await page.goto(
        'http://localhost/?assistant=' + assistant + (agent ? '&agent=' + agent.id : '&chat=' + conversationId),
      )
      if (agent) await expect(page.locator('.composer + .note')).toContainText(agent.title)
      const send = page.getByRole('button', { name: agent ? '发送给 Codex' : '发送', exact: true })
      const submit = async () => {
        await expect(send).toBeEnabled()
        await send.click()
        await expect(box).toHaveValue('')
        return sends().at(-1)!
      }
      const suggest = async (attempt: number) => {
        await box.fill(draft)
        await expect(suggestions).toHaveCount(expected.length)
        expect(await suggestions.evaluateAll((rows) => rows.map((row) => row.getAttribute('title')))).toEqual(expected)
        await expect
          .poll(() => read('usage'))
          .toMatchObject({ shown: usage.shown + attempt * expected.length, attached: usage.attached })
      }
      await expect(page.getByText(previous, { exact: true })).toBeVisible()
      await expect(box).toHaveValue('')
      await expect(suggestions).toHaveCount(0)
      await suggest(1)
      expect(sends()).toHaveLength(before)
      expect((await submit()).body).not.toHaveProperty('personal')
      await suggest(2)
      await suggestions.first().click()
      await expect(page.getByRole('button', { name: '本次全部移除' })).toBeVisible()
      expect(sends()).toHaveLength(before + 1)
      const sent = await submit()
      expect(sent.assistant).toBe(assistant)
      expect((sent.body as { personal?: unknown }).personal).toEqual([{ id, version }])
      expect(sent.url).toBe(agent ? 'agent/send' : 'conversations/' + conversationId + '/messages')
      if (agent) expect(sent.body).toMatchObject({ id: agent.id })
      if (agent?.settings?.gateway) expect(sent.body).toMatchObject({ gatewayOrigin: 'https://gateway.invalid' })
      await box.fill('继续上一条')
      expect((await submit()).body).not.toHaveProperty('personal')
      expect(sends()).toHaveLength(before + 3)
      await expect
        .poll(() => read('usage'))
        .toMatchObject({ shown: usage.shown + 2 * expected.length, attached: usage.attached + 1 })
      // Two saves can share a timestamp. Library order is independent of suggestion rank.
      const revisions = (list: PersonalItem[]) => list.map(({ id, version }) => [id, version]).sort()
      expect(revisions((await read('personal')) as PersonalItem[])).toEqual(revisions(items))
    }
    await check('main', main)
    expect(host.calls.filter((c) => c.url.startsWith('agent/') && c.url !== 'agent/list').map((c) => c.url)).toEqual([])
    await page.goto('about:blank')
    await host.restart()
    available = true
    for (const agent of agents) await check('main', main, agent)
    await check('life', life, agents[1])
    expect(external).toEqual([])
    expect(
      host.calls
        .filter((c) => c.url.startsWith('agent/') && !['agent/list', 'agent/poll', 'agent/send'].includes(c.url))
        .map((c) => c.url),
    ).toEqual([])
    expect(
      host.calls
        .filter((c) => c.url.startsWith('personal') && !['personal/state', 'personal/stamp'].includes(c.url))
        .map((c) => c.url),
    ).toEqual([])
    const nonSends = host.calls.filter((c) => !isSend(c))
    expect(nonSends.filter((c) => JSON.stringify(c).includes(draft)).map((c) => c.url)).toEqual([])
    expect(
      host.calls
        .filter((c) => [previous, muted, ...main, ...life].some((text) => JSON.stringify(c).includes(text)))
        .map((c) => c.url),
    ).toEqual([])
  } finally {
    await host.close()
    host.calls.length = 0
  }
})
