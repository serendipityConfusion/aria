import { expect, test, type Page } from '@playwright/test'
import { createHmac, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { HandoffStatus, HandoffProposal } from '../packages/contracts/index.js'
import { localHost } from './local-host.js'

for (const loseReply of [false, true])
  test(
    '无 CLI 的历史可删减后交给直连，确认只建空会话并保留来源草稿 · ' + (loseReply ? '丢失响应后重试' : '双击'),
    async ({ page }) => {
      let lost = false
      const host = await localHost(page, ({ url }, forward) => {
        if (loseReply && !lost && url === 'handoff/start') {
          lost = true
          return forward().then(() => {
            throw Error('LOCAL_CORE_UNAVAILABLE')
          })
        }
      })
      const id = randomUUID()
      try {
        await host.request({
          assistant: 'main',
          method: 'POST',
          url: 'drafts/import',
          body: {
            profile: {
              name: '团队入口',
              model: 'mock-chat',
              format: 'openai',
              baseUrl: 'http://127.0.0.1:5103/v1',
              apiKey: 'never-copy-this',
              contextWindow: 8192,
              maxOutputTokens: 1024,
            },
          },
        })
        if (loseReply) {
          await host.request({
            assistant: 'main',
            method: 'POST',
            url: 'personal/automatic',
            body: { enabled: true, version: null },
          })
          await host.request({
            assistant: 'main',
            method: 'POST',
            url: 'personal',
            body: { action: 'save', entry: { kind: 'preference', text: '保留固定引用', pinned: true } },
          })
        }
        await host.restart(async (dir, seed) => {
          const platform = '../packages/assistant-core/dist/platform/'
          const { createPgliteDriver } = await import(platform + 'pglite.js')
          const { protect } = await import(platform + 'sealed.js')
          const db = await createPgliteDriver(join(dir, 'postgres'))
          const history = {
            id,
            title: '已保存的工作',
            path: dir,
            identity: 'test',
            model: 'mock',
            threadId: 'native',
            lastMessageId: randomUUID(),
            revision: 2,
            status: loseReply ? 'failed' : 'completed',
            updated: 42,
            waiting: false,
            truncated: false,
            entries: [
              { id: '1', kind: 'user', text: '整理本周计划', title: '', turnId: 't' },
              { id: '2', kind: 'answer', text: '草稿已就绪', title: 'Codex', turnId: 't', status: 'completed' },
              { id: '3', kind: 'user', text: '只写中文', title: '', turnId: 'v' },
            ],
          }
          const key = createHmac('sha256', seed).update('codex-sessions').digest()
          const seal = (suffix: string) => JSON.stringify(protect(key, 'main:' + id + suffix, JSON.stringify(history)))
          await db.base.query("insert into desktop_codex values($1,'main',$2,$3)", [id, seal(':meta'), seal('')])
          await db.close()
        })
        await page.setViewportSize({ width: 360, height: 620 })
        await page.goto('http://localhost/?agent=' + id)
        const field = page.locator('.composer textarea')
        await expect(page.getByText('整理本周计划', { exact: true })).toBeVisible()
        await field.fill('留在原会话')
        await field.press('Enter')
        const open = async () => {
          await page.getByRole('button', { name: '选择会话模型' }).click()
          await page.locator('[data-model="mock-chat"]').click()
          await page.getByRole('button', { name: '交接对话', exact: true }).click()
        }
        await open()
        const dialog = page.getByRole('dialog', { name: '交接预览' })
        await expect(dialog).toContainText('现在不会发送')
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
        await open()
        await expect(dialog).toContainText('草稿已就绪')
        await dialog.getByRole('checkbox', { name: '近期原话' }).uncheck()
        await expect(dialog).not.toContainText('草稿已就绪')
        await expect(dialog).toContainText('只写中文')
        expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
        const confirm = dialog.getByRole('button', { name: '确认交接并打开新对话' })
        await expect(confirm).toBeInViewport()
        if (loseReply) {
          await confirm.click()
          await expect(dialog.getByRole('alert')).toBeVisible()
          await confirm.click()
        } else await confirm.dblclick()
        const back = page.getByRole('button', { name: '查看原对话' })
        await expect(back).toBeVisible()
        await expect(field).toHaveValue('')
        await expect(page.getByText(/首轮暂停自动记忆/)).toBeVisible()
        if (loseReply) {
          await page.getByRole('button', { name: '本次不记', exact: true }).click()
          const details = page.getByRole('dialog', { name: '本次个人记忆' })
          await expect(details).toContainText('保留固定引用')
          const allow = details.getByRole('checkbox', { name: '允许从本条消息自动记忆' })
          await expect(allow).not.toBeChecked()
          await expect(allow).toBeDisabled()
          await details.getByRole('button', { name: '本次移除' }).click()
          await expect(details).toHaveCount(0)
          await expect(page.getByRole('button', { name: '本次不记', exact: true })).toBeVisible()
        }
        await back.click()
        await expect(field).toHaveValue('留在原会话')
        await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
        await page.getByRole('button', { name: '打开新对话' }).click()
        await expect(back).toBeVisible()
        await page.reload()
        await expect(back).toBeVisible()
        const paths = host.calls.map((c) => c.url)
        const starts = host.calls.filter((c) => c.url === 'handoff/start')
        expect(starts).toHaveLength(loseReply ? 2 : 1)
        if (loseReply) expect(starts[1]?.body).toEqual(starts[0]?.body)
        expect(await host.request({ url: 'conversations', assistant: 'main', method: 'GET' })).toHaveLength(1)
        expect(
          paths.filter(
            (p) =>
              ['agent/create', 'agent/send', 'agent/models', 'agent/defaults', 'agent/login'].includes(p) ||
              /\/messages$/.test(p),
          ),
        ).toEqual([])
        expect(JSON.stringify(host.calls.filter((c) => c.url.startsWith('handoff/')))).not.toContain('never-copy-this')
      } finally {
        await host.close()
      }
    },
  )

test('直连 → 本机 Codex → 独立 Codex 各自保留草稿和交接状态，首轮仅附带已选记忆', async ({ page }) => {
  const direct = randomUUID()
  const first = randomUUID()
  const second = randomUUID()
  const links: HandoffStatus[] = []
  const history = (id: string) => links.filter((s) => s.from?.conversationId === id || s.to?.conversationId === id)
  const source = { conversationId: direct, title: '周报整理' }
  let sent = false
  let reselected = false
  const agent = (id: string) => ({
    id,
    title: id === first ? '本机处理' : '独立处理',
    path: '/tmp/mock',
    scratch: true,
    updated: 1,
    settings: { model: 'mock', effort: id === first && reselected ? 'low' : 'high', disabled: [] },
    model: 'mock',
    profile: id === first ? 'local' : 'aria',
    status: id === first && sent ? 'completed' : 'idle',
    revision: sent ? 3 : reselected ? 2 : 1,
    waiting: false,
    approvals: [],
    runId: '',
    entries: id === first && sent ? [{ id: '1', title: '', text: '再检查', kind: 'user' }] : [],
    handoffs: history(id),
    canResume: id === first && sent,
  })
  const host = await localHost(page, ({ url, body }) => {
    const input = body as { id: string; revision: number }
    if (url === 'conversations') return [{ ...source, handoffs: history(direct) }]
    if (url === 'conversations/' + direct)
      return {
        messages: [{ role: 'user', seq: 1, content: '整理周报' }],
        events: [],
        lastEventSeq: 0,
        task: null,
        handoffs: history(direct),
      }
    if (url === 'conversations/' + direct + '/requests') return []
    if (url === 'conversations/' + direct + '/poll')
      return new Promise((resolve) => setTimeout(() => resolve({ page: [], notices: [], mark: '1' }), 250))
    if (url === 'agent/list')
      return { available: true, items: links.flatMap((s) => (s.to ? [agent(s.to.conversationId)] : [])) }
    if (url === 'agent/poll') return agent(input.id)
    if (url === 'agent/models')
      return {
        provider: 'mock',
        defaultModel: 'mock',
        defaultEffort: 'high',
        models: [{ id: 'mock', label: 'mock', efforts: ['low', 'high'], defaultEffort: 'high' }],
      }
    if (url === 'handoff/preview')
      return {
        revision: randomUUID(),
        recipient: 'Codex 测试',
        model: 'mock',
        text: '仅供参考',
        sections: [{ id: 'first', label: '最初请求' }],
        contextChars: 4,
        truncated: false,
        running: false,
        stepLimit: !links.length,
      }
    if (url === 'handoff/start') {
      if ((body as HandoffProposal).retarget) {
        reselected = true
        links[0]!.updatedAt++
        return links[0]
      }
      const s: HandoffStatus = {
        handoffId: randomUUID(),
        status: 'departed',
        strategy: 'summary',
        from: (body as HandoffProposal).from,
        to: { engine: 'codex', conversationId: links.length ? second : first },
        contextChars: 4,
        truncated: false,
        createdAt: links.length,
        updatedAt: links.length,
        awaitingMessage: true,
      }
      links.push(s)
      return s
    }
    if (url.startsWith('handoff/status?id=')) return links.find((s) => url.endsWith(s.handoffId))
    if (url === 'agent/send') {
      sent = true
      delete links[0]!.awaitingMessage
      return agent(first)
    }
  })
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'personal/automatic',
      body: { enabled: true, version: null },
    })
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'personal',
      body: { action: 'save', entry: { kind: 'preference', text: '按时间排列', pinned: true } },
    })
    await page.goto('http://localhost/?chat=' + direct)
    const field = page.locator('.composer textarea')
    const picker = page.getByRole('button', { name: '选择会话模型' })
    const back = page.getByRole('button', { name: '查看原对话' })
    const forward = page.getByRole('button', { name: '打开新对话' })
    const transfer = async (profile: string) => {
      await picker.click()
      await page.locator('[data-provider="codex:' + profile + '"] [data-model="mock"]').click()
      await page.getByRole('button', { name: '交接对话', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '交接预览' })
      if (profile === 'local') await expect(dialog).toContainText('步数上限')
      await dialog.getByRole('button', { name: '确认交接并打开新对话' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(back).toBeVisible()
    }
    await expect(picker).toBeEnabled()
    await field.fill('直连草稿')
    await transfer('local')
    await expect(page).toHaveURL(new RegExp(first))
    await expect(field).toHaveValue('')
    await expect(picker).toBeEnabled()
    await expect(page.getByText(/首轮暂停自动记忆/)).toBeVisible()
    expect(host.calls.filter((c) => ['agent/create', 'agent/send', 'agent/login'].includes(c.url))).toEqual([])
    await expect(page.getByRole('button', { name: '本次不记', exact: true })).toBeVisible()
    await field.fill('再检查')
    await picker.click()
    await page.locator('.effort-grid input[value=low]').check()
    await page.locator('[data-provider="codex:local"] [data-model="mock"]').dblclick({ delay: 50 })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(picker).toContainText('low')
    await expect(page).toHaveURL(new RegExp(first))
    await expect(field).toHaveValue('再检查')
    await page.getByRole('button', { name: '发送给 Codex' }).click()
    await expect(picker).toBeEnabled()
    await expect(page.getByRole('button', { name: '自动记忆', exact: true })).toBeVisible()
    const sentBody = host.calls.find((c) => c.url === 'agent/send')?.body
    expect(sentBody).toMatchObject({ personal: [{ id: expect.any(String), version: expect.any(String) }] })
    expect(JSON.stringify(sentBody)).not.toContain('仅供参考')
    await field.fill('本机草稿')
    await transfer('aria')
    await expect(page).toHaveURL(new RegExp(second))
    await back.click()
    await expect(page).toHaveURL(new RegExp(first))
    await expect(field).toHaveValue('本机草稿')
    await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
    await expect(forward).toBeVisible()
    await back.click()
    await expect(page).toHaveURL(new RegExp(direct))
    await expect(field).toHaveValue('直连草稿')
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await forward.click()
    await expect(page).toHaveURL(new RegExp(first))
    expect(host.calls.filter((c) => c.url === 'handoff/start').map((c) => c.body)).toMatchObject([
      { from: { engine: 'direct', conversationId: direct }, to: { providerId: 'codex:local' } },
      {
        from: { engine: 'codex', conversationId: first },
        retarget: links[0]!.handoffId,
        to: { providerId: 'codex:local', effort: 'low' },
      },
      { from: { engine: 'codex', conversationId: first }, to: { providerId: 'codex:aria' } },
    ])
    // Another window removes C while B's banner is still visible.
    await expect(forward).toBeVisible()
    delete links[1]!.to
    delete links[1]!.awaitingMessage
    links[1]!.targetRemoved = true
    links[1]!.updatedAt++
    await forward.click()
    await expect(forward).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(first))
    await expect(picker).toBeEnabled()
    await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
  } finally {
    await host.close()
  }
})

test('网关换绑与切回原生均需交接，能力不兼容或首发回执未知时禁止重放', async ({ page }) => {
  const id = randomUUID()
  const target = randomUUID()
  const gateway = (id: string) => ({
    id,
    name: '模型网关',
    baseUrl: 'https://example.org/v1',
    format: 'openai-responses',
    model: 'mock',
    effort: 'high',
  })
  let capable = false
  let link: HandoffStatus | undefined
  const agent = (key: string) => ({
    id: key,
    title: key === id ? '网关来源' : '已接手',
    path: '/tmp/mock',
    scratch: true,
    updated: 1,
    status: key === id ? 'completed' : 'failed',
    waiting: false,
    approvals: [],
    runId: '',
    canResume: true,
    revision: 1,
    profile: 'local',
    entries: [{ id: '1', kind: 'user', title: '', text: '整理周报' }],
    model: 'mock',
    settings: { gateway: gateway(key === id ? 'old' : 'new'), model: 'mock', effort: 'high', disabled: [] },
    handoffs: link ? [link] : [],
  })
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'agent/list')
      return {
        available: true,
        items: link ? [agent(id), agent(target)] : [agent(id)],
        compatibility: { warning: '未知版本，可尝试新回合' },
      }
    if (url === 'agent/poll') return agent((body as { id: string }).id)
    if (url === 'agent/models')
      return {
        provider: 'mock',
        defaultModel: 'mock',
        defaultEffort: 'high',
        models: [{ id: 'mock', label: 'mock', efforts: ['high'], defaultEffort: 'high' }],
        gateways: [gateway('old'), gateway('new')],
      }
    if (url === 'handoff/preview') {
      if (!capable) throw Error('HANDOFF_CAPABILITY')
      return {
        revision: randomUUID(),
        recipient: 'https://example.org · 本机 Codex 网关',
        model: 'mock',
        text: '资料',
        sections: [{ id: 'first', label: '最初请求' }],
        contextChars: 2,
        truncated: false,
        running: false,
      }
    }
    if (url === 'handoff/start') {
      link = {
        handoffId: randomUUID(),
        status: 'departed',
        strategy: 'summary',
        from: { engine: 'codex', conversationId: id },
        to: { engine: 'codex', conversationId: target },
        contextChars: 2,
        truncated: false,
        createdAt: 1,
        updatedAt: 2,
        delivery: 'unknown',
      }
      return link
    }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    const picker = page.getByRole('button', { name: '选择会话模型' })
    const dialog = page.getByRole('dialog', { name: '交接预览' })
    const confirm = dialog.getByRole('button', { name: '确认交接并打开新对话' })
    const select = async (provider: string) => {
      await picker.click()
      await page.locator('[data-provider="' + provider + '"] [data-model="mock"]').click()
      await page.getByRole('button', { name: '交接对话', exact: true }).click()
    }
    // A binding locks the recipient, not the current gateway's effort.
    await picker.click()
    await expect(page.locator('.effort-grid input[value=high]')).toBeChecked()
    await page.locator('.effort-grid input[value=low]').check()
    await expect(page.getByRole('button', { name: '确认切换', exact: true })).toBeEnabled()
    await page.keyboard.press('Escape')
    await select('codex:local')
    await expect(dialog.getByRole('alert')).toContainText('未受信任')
    await expect(confirm).toBeDisabled()
    await dialog.getByRole('button', { name: '返回' }).click()
    capable = true
    await select('gateway:local:new')
    await expect(dialog).toContainText('本机 Codex 网关')
    await confirm.click()
    await expect(page).toHaveURL(new RegExp(target))
    await expect(page.getByText(/无法核实首条消息的发送结果/)).toBeVisible()
    await expect(picker).toBeDisabled()
    await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
    await expect(page.locator('.composer textarea')).toHaveAttribute('readonly', '')
    expect(host.calls.filter((c) => c.url === 'handoff/preview').map((c) => c.body)).toMatchObject([
      { to: { providerId: 'codex:local', model: 'mock' } },
      { to: { providerId: 'gateway:local:new', model: 'mock', binding: 'new' } },
    ])
    expect(
      host.calls.filter((c) => ['agent/create', 'agent/send', 'agent/login', 'agent/configure'].includes(c.url)),
    ).toEqual([])
  } finally {
    await host.close()
  }
})

async function directProviders(page: Page, host: Awaited<ReturnType<typeof localHost>>) {
  const requests: { path: string; text: string }[] = []
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const picker = page.locator('.provider-picker')
  const field = page.locator('.composer textarea')
  const open = async (name: string, model = 'sample') => {
    await button('选择会话模型').click()
    await picker.getByRole('button', { name: new RegExp(model + ' · 本机 · ' + name) }).click()
  }
  const send = async (text: string, model = 'sample') => {
    await expect(button('选择会话模型')).toContainText(model)
    await expect(field).toBeEditable()
    await field.fill(text)
    await expect(field).toHaveValue(text)
    await button('发送').click({ timeout: 5000 })
    await expect(page.locator('.answer').last()).toContainText('回复完成', { timeout: 12000 })
    await expect(button('选择会话模型')).toBeEnabled()
  }
  await page.context().route('https://mock.example.test/**', async (route) => {
    const req = route.request()
    const headers = {
      'Access-Control-Allow-Origin': 'http://localhost',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'content-type, authorization, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
    }
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const path = new URL(req.url()).pathname
    requests.push({ path, text: req.postData()! })
    const tool = req.postDataJSON().tools?.[0]
    const intent = (tool?.function?.name ?? tool?.name) === 'aria_intent'
    const name = intent ? 'aria_intent' : 'aria_finish'
    const input = intent ? { keywords: [], relation: 'new' } : { text: '回复完成' }
    if (path.endsWith('/messages')) {
      return route.fulfill({
        headers,
        json: {
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call', name, input }],
        },
      })
    }
    const fn = { name, arguments: JSON.stringify(input) }
    if (path.endsWith('/responses')) {
      return route.fulfill({
        headers,
        json: {
          status: 'completed',
          output: [{ type: 'function_call', call_id: 'call', ...fn }],
        },
      })
    }
    return route.fulfill({
      headers,
      json: {
        choices: [
          { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      },
    })
  })
  for (const [name, path, format] of [
    ['甲', 'a', 'openai'],
    ['乙', 'b', 'openai'],
    ['丙', 'c', 'openai-responses'],
    ['丁', 'd', 'anthropic'],
  ] as const) {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts/import',
      body: {
        profile: {
          name,
          model: 'sample',
          format,
          baseUrl: 'https://mock.example.test/' + path,
          apiKey: 'test-fixture-key',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
        models: [{ model: 'alternate' }],
      },
    })
  }
  await page.setViewportSize({ width: 360, height: 620 })
  await page.goto('http://localhost/')
  await open('甲')
  await button('选用模型').click()
  await send('整理旅行计划')

  return { host, requests, button, picker, field, open, send }
}

const directTest = test.extend<{ direct: Awaited<ReturnType<typeof directProviders>> }>({
  direct: async ({ page }, use) => {
    const host = await localHost(page)
    try {
      await use(await directProviders(page, host))
    } finally {
      await host.close()
    }
  },
})

directTest('直连跨提供方默认交接，同一提供方可换模型，明确确认后可原地切换', async ({ page, direct }) => {
  const { host, requests, button, picker, field, open, send } = direct
  const source = page.url()
  const before = requests.length
  expect(before).toBeGreaterThan(0)
  expect(requests.every((r) => r.path === '/a/chat/completions')).toBe(true)
  await field.fill('旧会话的草稿')
  await open('甲', 'alternate')
  await expect(button('确认切换')).toBeVisible()
  await expect(button('交接对话')).toHaveCount(0)
  await picker.getByRole('button', { name: /sample · 本机 · 乙/ }).click()
  await expect(picker.locator('.apply-model')).toHaveText('交接对话')
  await expect(button('原地切换')).toBeInViewport()
  await button('原地切换').click()
  await expect(picker).toContainText('已有消息和摘要')
  await expect(picker).toContainText('https://mock.example.test/b')
  await expect(button('确认原地切换')).toBeInViewport()
  expect(await picker.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
  await button('改为交接').click()
  await expect(picker.locator('.apply-model')).toHaveText('交接对话')
  await button('原地切换').click()
  await page.keyboard.press('Escape')
  await open('乙')
  await button('交接对话').click()
  const dialog = page.getByRole('dialog', { name: '交接预览' })
  await expect(dialog).toContainText('整理旅行计划')
  await expect(dialog).toContainText('来源 · Aria 直连 · 甲')
  await expect(dialog).toContainText('接收方 · sample · https://mock.example.test/… · 乙')
  await expect(dialog).not.toContainText('旧会话的草稿')
  await button('确认交接并打开新对话').click()
  await expect(button('查看原对话')).toBeVisible()
  const target = page.url()
  expect(target).not.toBe(source)
  await expect(field).toHaveValue('')
  await button('查看原对话').click()
  await expect(page).toHaveURL(source)
  await expect(field).toHaveValue('旧会话的草稿')
  await expect(field).toHaveAttribute('readonly', '')
  await button('打开新对话').click()
  await expect(page).toHaveURL(target)
  await page.goto('about:blank')
  await host.restart()
  await page.goto(target)
  await expect(button('查看原对话')).toBeVisible()
  expect(requests).toHaveLength(before)
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(0)
  await expect(button('选择会话模型')).toBeEnabled()
  await send('接着写')
  const first = requests.slice(before)
  expect(first.length).toBeGreaterThan(0)
  for (const r of first) {
    expect(r.path).toBe('/b/chat/completions')
    expect(r.text).toContain('整理旅行计划')
    expect(r.text).not.toContain('旧会话的草稿')
  }
  await open('甲')
  await button('原地切换').click()
  await button('确认原地切换').click()
  await expect(picker).toHaveCount(0)
  await expect(page).toHaveURL(target)
  await expect(button('选择会话模型')).toHaveAttribute('title', /甲/)
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(1)
  expect(host.calls.filter((c) => c.url === 'handoff/start')).toHaveLength(1)
  expect(host.calls.filter((c) => c.url.startsWith('agent/') && c.url !== 'agent/list')).toEqual([])
  expect(JSON.stringify(host.calls.filter((c) => c.url.startsWith('handoff/')))).not.toContain('test-fixture-key')
})

directTest('直连跨提供方校验实际绑定，确认前或首发前接收方地址变化均阻止外发', async ({ page, direct }) => {
  const { host, open, requests, button } = direct
  const before = requests.length
  const drafts = (await host.request({ assistant: 'main', method: 'GET', url: 'drafts' })) as {
    localId: string
    version: string
    profile: { name: string; baseUrl: string }
    models: { binding: string; model: string }[]
  }[]
  const a = drafts.find((d) => d.profile.name === '甲')!
  const b = drafts.find((d) => d.profile.name === '乙')!
  const source = page.url()
  await expect(
    host.request({
      assistant: 'main',
      method: 'POST',
      url: 'handoff/preview',
      body: {
        from: { engine: 'direct', conversationId: new URL(source).searchParams.get('chat') },
        to: { providerId: 'local:' + a.localId, model: 'alternate', binding: 'local:' + a.models[0]!.binding },
        strategy: 'summary',
      },
    }),
  ).rejects.toThrow('HANDOFF_RECIPIENT')
  const edit = (expected: string, next: typeof b) =>
    host.request({ assistant: 'main', method: 'POST', url: 'drafts', body: { localId: b.localId, expected, next } })
  const changed = {
    ...b,
    version: randomUUID(),
    profile: { ...b.profile, baseUrl: 'https://mock.example.test/changed' },
  }
  await open('乙')
  await button('交接对话').click()
  const confirm = button('确认交接并打开新对话')
  await expect(confirm).toBeEnabled()
  await edit(b.version, changed)
  await confirm.click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('来源或接收方已变化')
  await expect(confirm).toBeDisabled()
  await expect(page).toHaveURL(source)
  await edit(changed.version, b)
  await button('重新预览').click()
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(button('查看原对话')).toBeVisible()
  const url = 'conversations/' + new URL(page.url()).searchParams.get('chat')
  const read = () => host.request({ assistant: 'main', method: 'GET', url })
  const { conversationModel } = await read()
  await edit(b.version, changed)
  await expect(
    host.request({
      assistant: 'main',
      method: 'POST',
      url: url + '/messages',
      modelRouteId: conversationModel.modelRouteId,
      body: { clientMessageId: randomUUID(), text: '不应发送' },
    }),
  ).rejects.toThrow('STALE_REVISION')
  expect(await read()).toMatchObject({ messages: [], handoffs: [{ awaitingMessage: true }] })
  await host.request({ assistant: 'main', method: 'DELETE', url })
  await page.goto(source)
  await expect(page.locator('.handoff-banner')).toContainText('关联对话已删除')
  await expect(direct.field).toHaveAttribute('readonly', '')
  await open('乙')
  await expect(button('原地切换')).toHaveCount(0)
  await button('交接对话').click()
  await expect(confirm).toBeEnabled()
  expect(requests).toHaveLength(before)
})

directTest('直连跨提供方连续交接仅引用本段用户原话，链路可区分接手和转出', async ({ page, direct }) => {
  const { open, send, button, requests, field } = direct
  const start = async (name: string) => {
    await open(name)
    await button('交接对话').click()
    await expect(button('确认交接并打开新对话')).toBeEnabled()
  }
  const initial = requests.length
  await start('丙')
  await button('确认交接并打开新对话').click()
  await expect(button('查看原对话')).toBeVisible()
  await send('接着写')
  const middle = page.url()
  const before = requests.length
  expect(before).toBeGreaterThan(initial)
  for (const r of requests.slice(initial)) {
    expect(r.path).toBe('/c/responses')
    expect(r.text).toContain('整理旅行计划')
  }
  await start('丁')
  const summary = page.getByRole('dialog').locator('pre')
  await expect(summary).toContainText('接着写')
  await expect(summary).not.toContainText('整理旅行计划')
  await expect(summary).not.toContainText('回复完成')
  await button('确认交接并打开新对话').click()
  await expect(page).not.toHaveURL(middle)
  const last = page.url()
  await button('查看原对话').click()
  await expect(page).toHaveURL(middle)
  await page.reload()
  await expect(button('查看原对话')).toBeVisible()
  await expect(button('打开新对话')).toBeVisible()
  await expect(field).toHaveAttribute('readonly', '')
  await page.getByRole('tab', { name: '调用链路' }).click()
  const panel = page.getByRole('tabpanel', { name: '调用链路' })
  await panel.getByRole('button', { name: '交接', exact: true }).click()
  const rows = panel.locator('.trace-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: '来自 Aria 直连' })).toHaveCount(1)
  await rows.filter({ hasText: '转交给 Aria 直连' }).click()
  await panel.getByRole('button', { name: '打开新对话' }).click()
  await expect(page).toHaveURL(last)
  await expect(page.getByRole('tab', { name: '对话', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(requests).toHaveLength(before)
  await send('补上日期')
  expect(requests.length).toBeGreaterThan(before)
  for (const r of requests.slice(before)) {
    expect(r.path).toBe('/d/messages')
    expect(r.text).toContain('接着写')
    expect(r.text).not.toContain('整理旅行计划')
    expect(r.text).not.toContain('回复完成')
  }
})

directTest('API 交接时选定推理强度，重启后首发使用所选档位', async ({ page, direct }) => {
  const { host, button, open, send, requests, picker } = direct
  const before = requests.length
  await open('乙')
  const high = picker.locator('.effort-grid input[value=high]')
  await expect(high).toBeVisible()
  await high.check()
  await button('交接对话').click()
  await expect(page.getByRole('dialog')).toContainText('推理强度 · high')
  await button('确认交接并打开新对话').click()
  await expect(button('查看原对话')).toBeVisible()
  const target = page.url()
  await page.goto('about:blank')
  await host.restart()
  await page.goto(target)
  await button('选择会话模型').click()
  await expect(high).toBeChecked()
  await page.keyboard.press('Escape')
  expect(requests).toHaveLength(before)
  await send('继续整理')
  expect(requests.length).toBeGreaterThan(before)
  for (const req of requests.slice(before)) expect(JSON.parse(req.text).reasoning_effort).toBe('high')
})

directTest('首发前换直连模型重新确认已选摘要，保留当前草稿并按最终协议发送', async ({ page, direct }) => {
  const { open, button, field, picker, requests, send, host } = direct
  const before = requests.length
  await open('乙')
  await button('交接对话').click()
  const dialog = page.getByRole('dialog', { name: '交接预览' })
  const summary = dialog.locator('pre')
  await expect(summary).toContainText('整理旅行计划')
  await dialog.getByRole('checkbox', { name: '近期原话' }).uncheck()
  await expect(summary).not.toContainText('回复完成')
  const text = await summary.textContent()
  await button('确认交接并打开新对话').click()
  await expect(button('查看原对话')).toBeVisible()
  const target = page.url()
  const url = 'conversations/' + new URL(target).searchParams.get('chat')
  const { conversationModel } = await host.request({ assistant: 'main', method: 'GET', url })
  await field.fill('暂存的草稿')
  await expect(button('选择会话模型')).toBeEnabled()
  await open('乙', 'alternate')
  await button('更换接收方').click()
  await expect(summary).toHaveText(text!)
  await button('返回').click()
  await expect(field).toHaveValue('暂存的草稿')
  await expect(button('选择会话模型')).toContainText('sample')
  await open('丙')
  await picker.locator('.effort-grid input[value=medium]').check()
  await button('更换接收方').click()
  await expect(summary).toHaveText(text!)
  await expect(dialog).not.toContainText('暂存的草稿')
  await expect(dialog).toContainText('接收方 · sample · https://mock.example.test/… · 丙')
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await button('确认更换接收方').click()
  await expect(dialog).toHaveCount(0)
  await expect(button('选择会话模型')).toHaveAttribute('title', /丙/)
  await expect(page).toHaveURL(target)
  await expect(field).toHaveValue('暂存的草稿')
  await expect(
    host.request({
      assistant: 'main',
      method: 'POST',
      url: url + '/messages',
      modelRouteId: conversationModel.modelRouteId,
      body: { text: '旧窗口草稿', clientMessageId: randomUUID() },
    }),
  ).rejects.toThrow('PROFILE_CHANGED')
  expect(requests).toHaveLength(before)
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(0)
  await send('接着写')
  expect(requests.length).toBeGreaterThan(before)
  for (const req of requests.slice(before)) {
    expect(req.path).toBe('/c/responses')
    expect(JSON.parse(req.text).reasoning.effort).toBe('medium')
    expect(req.text).not.toContain('回复完成')
    expect(req.text).toContain('整理旅行计划')
  }
  await button('查看原对话').click()
  await expect(button('打开新对话')).toBeVisible()
  await expect(field).toHaveAttribute('readonly', '')
})

directTest(
  '首发前可在同一 API 提供方内换模型或只改推理强度，Anthropic 仅收到最后确认的档位',
  async ({ page, direct }) => {
    const { open, button, picker, requests, send, host } = direct
    const before = requests.length
    await open('丁')
    const level = (value: string) => picker.locator('.effort-grid input[value=' + value + ']')
    await expect(level('minimal')).toHaveCount(0)
    await level('low').check()
    await button('原地切换').click()
    await expect(level('low')).toBeChecked()
    await button('改为交接').click()
    await expect(level('low')).toBeChecked()
    await button('交接对话').click()
    await button('确认交接并打开新对话').click()
    await expect(button('选择会话模型')).toContainText('low')
    const url = page.url()
    const change = async (effort: string) => {
      await level(effort).check()
      await button('更换接收方').click()
      await expect(page.getByRole('dialog')).toContainText('推理强度 · ' + effort)
      await button('确认更换接收方').click()
      await expect(button('选择会话模型')).toContainText(effort)
      await expect(page).toHaveURL(url)
    }
    await open('丁', 'alternate')
    await change('medium')
    await button('选择会话模型').click()
    await expect(level('medium')).toBeChecked()
    await change('max')
    expect(requests).toHaveLength(before)
    await send('继续整理', 'alternate')
    expect(requests.length).toBeGreaterThan(before)
    for (const req of requests.slice(before)) {
      expect(req.path).toBe('/d/messages')
      expect(JSON.parse(req.text)).toMatchObject({ model: 'alternate', output_config: { effort: 'max' } })
    }
    const proposal = host.calls.filter((c) => c.url === 'handoff/preview').at(-1)!.body
    await expect(
      host.request({ assistant: 'main', method: 'POST', url: 'handoff/preview', body: proposal }),
    ).rejects.toThrow('HANDOFF_LOCKED')
    await button('选择会话模型').click()
    await expect(level('max')).toBeChecked()
    await level('high').check()
    await expect(button('确认切换')).toBeEnabled()
    await expect(button('更换接收方')).toHaveCount(0)
  },
)

directTest('双击模型立即切换，单击保留选择和推理强度，再次双击当前模型不重复写入', async ({ page, direct }) => {
  const { button, field, picker, requests, host } = direct
  await page.setViewportSize({ width: 1200, height: 840 })
  const before = requests.length
  const source = page.url()
  await field.fill('双击也要保留草稿')
  const trigger = button('选择会话模型')
  const alternate = picker.getByRole('button', { name: /alternate · 本机 · 甲/ })
  const changes = () => host.calls.filter((c) => c.url.endsWith('/model'))
  await trigger.click()
  await alternate.dblclick({ delay: 50 })
  await expect(picker).toHaveCount(0)
  await expect(trigger).toContainText('alternate')
  expect(changes()).toHaveLength(1)
  await trigger.click()
  const original = picker.getByRole('button', { name: /sample · 本机 · 甲/ })
  await original.click()
  await expect(button('确认切换')).toBeEnabled()
  await picker.locator('.effort-grid input[value=high]').check()
  await original.dblclick()
  await expect(picker).toHaveCount(0)
  await expect(trigger).toContainText('sample · high')
  await trigger.click()
  await original.dblclick()
  await expect(picker).toHaveCount(0)
  expect(changes()).toHaveLength(2)
  await expect(page).toHaveURL(source)
  await expect(field).toHaveValue('双击也要保留草稿')
  expect(requests).toHaveLength(before)
})

directTest('交接后双击模型直接改选，只提交一次，保留草稿和删减后的摘要', async ({ page, direct }) => {
  const { button, field, open, picker, requests, host, send } = direct
  const before = requests.length
  await open('乙')
  await button('交接对话').click()
  const preview = page.getByRole('dialog', { name: '交接预览' })
  await preview.getByRole('checkbox', { name: '近期原话' }).uncheck()
  await expect(preview.locator('pre')).not.toContainText('回复完成')
  await button('确认交接并打开新对话').click()
  await expect(button('查看原对话')).toBeVisible()
  const target = page.url()
  await field.fill('尚未发送的内容')
  await button('选择会话模型').click()
  const row = picker.getByRole('button', { name: /alternate · 本机 · 丙/ })
  await row.dblclick({ delay: 50 })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(button('选择会话模型')).toContainText('alternate')
  await expect(button('选择会话模型')).toHaveAttribute('title', /丙/)
  expect(host.calls.filter((c) => c.url === 'handoff/start')).toHaveLength(2)
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(0)
  await expect(field).toHaveValue('尚未发送的内容')
  await expect(page).toHaveURL(target)
  expect(requests).toHaveLength(before)
  await send('继续', 'alternate')
  expect(requests.length).toBeGreaterThan(before)
  for (const r of requests.slice(before)) {
    expect(r.path).toBe('/c/responses')
    expect(r.text).toContain('整理旅行计划')
    expect(r.text).not.toContain('回复完成')
  }
})

directTest('双击另一家 API 提供方原地切换，保留已有消息和草稿，不新建交接', async ({ page, direct }) => {
  const { field, picker, button, requests, host } = direct
  const source = page.url()
  const before = requests.length
  await field.fill('另一家 API 的草稿')
  await button('选择会话模型').click()
  const next = picker.getByRole('button', { name: /sample · 本机 · 乙/ })
  await next.dblclick({ delay: 50 })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(button('选择会话模型')).toHaveAttribute('title', /乙/)
  await expect(page).toHaveURL(source)
  await expect(field).toHaveValue('另一家 API 的草稿')
  await expect(page.locator('.answer').last()).toContainText('回复完成')
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(1)
  expect(host.calls.filter((c) => c.url.startsWith('handoff/'))).toHaveLength(0)
  expect(requests).toHaveLength(before)
})

directTest('空白对话双击列表末尾的模型不会因说明区域变化而选错行', async ({ page, direct }) => {
  const { field, picker, button, requests, host } = direct
  await page.goto('http://localhost/')
  await page.setViewportSize({ width: 1160, height: 800 })
  const before = requests.length
  await field.fill('空白草稿')
  await button('选择会话模型').click()
  const last = picker.locator('button[data-model]').last()
  await expect(last).toBeVisible()
  const label = await last.getAttribute('aria-label')
  await last.dblclick({ delay: 65 })
  await expect(picker).toHaveCount(0)
  const [model, , name] = label!.split(' · ')
  await expect(button('选择会话模型')).toContainText(model!)
  await expect(button('选择会话模型')).toHaveAttribute('title', new RegExp(name!))
  await expect(field).toHaveValue('空白草稿')
  expect(host.calls.filter((c) => c.url === 'handoff/start')).toHaveLength(0)
  expect(requests).toHaveLength(before)
})

for (const draft of ['', '已有新草稿']) {
  test('首轮失败双击同名本机模型，保留目录且等待手动发送 · ' + (draft || '回填原文'), async ({ page }) => {
    const id = randomUUID()
    const gateway = {
      id: 'old',
      name: 'codeProxy',
      baseUrl: 'https://gateway.invalid/v1',
      format: 'openai-responses',
      model: 'mock',
      effort: 'high',
    }
    let changed = false
    const view = () => ({
      id,
      title: '整理报告',
      path: '/tmp/mock',
      scratch: true,
      updated: 1,
      status: 'failed',
      waiting: false,
      approvals: [],
      canResume: !changed,
      canRecover: true,
      runId: 'first',
      revision: changed ? 2 : 1,
      profile: 'local',
      model: 'mock',
      fileScope: {
        version: 1,
        state: 'selected',
        directories: [{ rootId: 'a', alias: '周报', identity: 'b', path: '' }],
      },
      entries: [
        { id: 'first', kind: 'user', title: '', text: '整理报告', turnId: 't' },
        { id: 'error', kind: 'notice', title: '', text: '网关返回 HTTP 503' },
      ],
      settings: changed
        ? { model: '', effort: '', disabled: [] }
        : { gateway, model: 'mock', effort: 'high', disabled: [] },
    })
    const host = await localHost(page, ({ url }) => {
      if (url === 'agent/list') return { available: true, items: [view()] }
      if (url === 'agent/poll') return view()
      if (url === 'agent/models')
        return {
          provider: 'mock',
          defaultModel: 'mock',
          defaultEffort: 'high',
          models: [{ id: 'mock', label: 'mock', efforts: ['high'], defaultEffort: 'high' }],
          gateways: [gateway],
        }
      if (url === 'agent/defaults') return { model: 'mock', effortPreset: 'high', effectiveEffort: 'high' }
      if (url === 'agent/recover') {
        changed = true
        return view()
      }
    })
    try {
      await page.goto('http://localhost/?agent=' + id)
      const field = page.getByRole('textbox', { name: '发送消息' })
      await expect(page.getByText('网关返回 HTTP 503')).toBeVisible()
      if (draft) await field.fill(draft)
      await page.getByRole('button', { name: '选择会话模型' }).click()
      const row = page.locator('[data-provider="codex:local"] [data-model=""]')
      await row.click()
      await expect(page.getByRole('button', { name: '确认切换', exact: true })).toBeEnabled()
      await expect(page.locator('.picker-notices')).toContainText('目录')
      await row.dblclick()
      await expect(page.getByRole('dialog', { name: '选择会话模型' })).toHaveCount(0)
      await expect(field).toHaveValue(draft || '整理报告')
      await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeEnabled()
      expect(host.calls.filter((c) => c.url === 'agent/recover').map((c) => c.body)).toMatchObject([
        { id, revision: 1, profile: 'local', settings: { model: '' }, confirm: true },
      ])
      expect(host.calls.filter((c) => c.url === 'agent/send' || c.url.startsWith('handoff/'))).toEqual([])
      if (!draft) {
        await field.fill('')
        await page.getByRole('button', { name: '重新编辑上次消息' }).click()
        await expect(field).toHaveValue('整理报告')
      }
    } finally {
      await host.close()
    }
  })
}
