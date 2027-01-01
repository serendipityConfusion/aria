import { readFile } from 'node:fs/promises'
import { openTaskSettings } from './settings.js'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { expect, test, type Page } from '@playwright/test'
import { createHmac, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { HandoffStatus, HandoffProposal } from '../packages/contracts/index.js'
import { localHost } from './local-host.js'

for (const scenario of ['双击', '丢失响应后重试', '已停用网关'])
  test('无 CLI 的历史可删减后交给直连，在当前对话保留历史与草稿 · ' + scenario, async ({ page }) => {
    const loseReply = scenario === '丢失响应后重试'
    const retired = scenario === '已停用网关'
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
        url: 'drafts',
        body: draftFixture({
          profile: {
            name: '团队入口',
            model: 'mock-chat',
            format: 'openai',
            baseUrl: 'http://127.0.0.1:5103/v1',
            apiKey: 'never-copy-this',
            contextWindow: 8192,
            maxOutputTokens: 1024,
          },
        }),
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
          ...(retired && {
            settings: {
              gateway: {
                id: 'retired',
                name: '历史服务',
                baseUrl: 'https://old.invalid/v1',
                model: 'mock-chat',
                format: 'openai-responses',
              },
              model: 'mock-chat',
              disabled: [],
            },
          }),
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
      if (retired) await expect(page.getByText(/原网关已停用/).first()).toBeVisible()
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
      await dialog.locator('summary').click()
      await expect(dialog).toContainText('草稿已就绪')
      await dialog.getByRole('checkbox', { name: '近期原话' }).uncheck()
      await expect(dialog).not.toContainText('草稿已就绪')
      await expect(dialog).toContainText('只写中文')
      expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
      const confirm = dialog.getByRole('button', { name: '确认交接' })
      await expect(confirm).toBeInViewport()
      if (loseReply) {
        await confirm.click()
        await expect(dialog.getByRole('alert')).toBeVisible()
        await confirm.click()
      } else await confirm.dblclick()
      await expect(page.locator('.handoff-marker')).toContainText('已交接')
      await expect(field).toHaveValue('留在原会话')
      await expect(page.getByText('草稿已就绪', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '查看原对话' })).toHaveCount(0)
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
      await expect(field).toBeEditable()
      await page.reload()
      await expect(page.locator('.handoff-marker')).toHaveCount(1)
      await expect(page.locator('article .user')).toHaveCount(2)
      await expect(page.locator('.room .title')).toHaveText('已保存的工作')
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
  })

test('直连 → 本机 Codex → 独立 Codex 同一时间线保留草稿和交接状态，首轮仅附带已选记忆', async ({ page }) => {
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
    if (url === 'conversations/' + direct + '/audit')
      return [
        {
          event: 'tool.denied',
          code: 'PERMISSION_DENIED',
          callId: 'before-handoff',
          toolId: 'files.list',
          time: new Date().toISOString(),
          attempt: 0,
          version: '1',
          policyRevision: 1,
          taskId: 'earlier',
        },
      ]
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
        ...((body as HandoffProposal).inline && { inline: true }),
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
    const transfer = async (profile: string) => {
      await picker.click()
      await page.locator('[data-provider="codex:' + profile + '"] [data-model="mock"]').click()
      await page.getByRole('button', { name: '交接对话', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '交接预览' })
      if (profile === 'local') await expect(dialog).toContainText('步数上限')
      await dialog.getByRole('button', { name: '确认交接' }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.locator('.handoff-marker')).toHaveCount(links.length)
    }
    await expect(picker).toBeEnabled()
    await field.fill('直连草稿')
    await transfer('local')
    await expect(page).toHaveURL(new RegExp(direct))
    await expect(field).toHaveValue('直连草稿')
    await expect(picker).toBeEnabled()
    await expect(page.locator('.handoff-marker')).toContainText('下条消息')
    expect(host.calls.filter((c) => ['agent/create', 'agent/send', 'agent/login'].includes(c.url))).toEqual([])
    await expect(page.getByRole('button', { name: '本次不记', exact: true })).toBeVisible()
    await field.fill('再检查')
    await picker.click()
    await page.locator('.effort-grid input[value=low]').check()
    await page.locator('[data-provider="codex:local"] [data-model="mock"]').dblclick({ delay: 50 })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(picker).toContainText('low')
    await expect(page).toHaveURL(new RegExp(direct))
    await expect(field).toHaveValue('再检查')
    await page.getByRole('button', { name: '发送给 Codex' }).click()
    await expect(picker).toBeEnabled()
    await expect(page.getByRole('button', { name: '自动记忆', exact: true })).toBeVisible()
    const sentBody = host.calls.find((c) => c.url === 'agent/send')?.body
    expect(sentBody).toMatchObject({ personal: [{ id: expect.any(String), version: expect.any(String) }] })
    expect(JSON.stringify(sentBody)).not.toContain('仅供参考')
    await field.fill('本机草稿')
    await transfer('aria')
    await expect(page).toHaveURL(new RegExp(direct))
    await expect(field).toHaveValue('本机草稿')
    await expect(field).toBeEditable()
    await expect(page.locator('article .user')).toHaveCount(2)
    await expect(page.locator('nav .conversation-row')).toHaveCount(1)
    await expect(page.locator('article')).toContainText('整理周报')
    await expect(page.locator('article')).toContainText('再检查')
    expect(host.calls.filter((c) => c.url === 'handoff/start').map((c) => c.body)).toMatchObject([
      { from: { engine: 'direct', conversationId: direct }, to: { providerId: 'codex:local' } },
      {
        from: { engine: 'codex', conversationId: first },
        retarget: links[0]!.handoffId,
        to: { providerId: 'codex:local', effort: 'low' },
      },
      { from: { engine: 'codex', conversationId: first }, to: { providerId: 'codex:aria' } },
    ])
    await page.reload()
    await expect(page.locator('.handoff-marker')).toHaveCount(2)
    await expect(page.locator('article .user')).toHaveCount(2)
    await page.getByRole('tab', { name: '调用链路' }).click()
    await page.getByRole('button', { name: '仅异常' }).click()
    await expect(page.locator('.trace-row')).toHaveText([/未派发/])
  } finally {
    await host.close()
  }
})

test('停用网关只允许交给原生或直连，能力不兼容或首发回执未知时禁止重放', async ({ page }) => {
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
    settings: { ...(key === id && { gateway: gateway('old') }), model: 'mock', effort: 'high', disabled: [] },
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
        recipient: '本机 Codex · mock',
        scope: {
          state: 'selected',
          target: 'codex-read-only',
          tools: ['files.read'],
          directories: [{ alias: '研发', path: '项目/周报' }],
        },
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
    const confirm = dialog.getByRole('button', { name: '确认交接' })
    const select = async (provider: string) => {
      await picker.click()
      await page.locator('[data-provider="' + provider + '"] [data-model="mock"]').click()
      await page.getByRole('button', { name: '交接对话', exact: true }).click()
    }
    await expect(page.getByText(/原网关已停用/).first()).toBeVisible()
    await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
    await picker.click()
    await expect(page.locator('[data-provider="codex:local"] [data-model="mock"]')).toBeVisible()
    await expect(page.locator('[data-provider^="gateway:"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await select('codex:local')
    await expect(dialog.getByRole('alert')).toContainText('未受信任')
    await expect(confirm).toBeDisabled()
    await dialog.getByRole('button', { name: '返回' }).click()
    capable = true
    await select('codex:local')
    await expect(dialog).toContainText('本机 Codex · mock')
    const scope = dialog.getByRole('region', { name: '交接后的任务范围' })
    await expect(scope).toContainText('研发/项目/周报')
    await expect(scope).toContainText('只读沙箱')
    await expect(scope).toContainText('不转移原项目')
    await expect(dialog.locator('pre')).not.toContainText('研发')
    await confirm.click()
    await expect(page).toHaveURL(new RegExp(target))
    await expect(page.getByText(/无法核实首条消息的发送结果/)).toBeVisible()
    await page.getByRole('button', { name: '查看交接记录' }).click()
    await expect(page.getByText('首发待核对', { exact: true }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(picker).toBeDisabled()
    await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
    await expect(page.locator('.composer textarea')).toHaveAttribute('readonly', '')
    expect(host.calls.filter((c) => c.url === 'handoff/preview').map((c) => c.body)).toMatchObject([
      { to: { providerId: 'codex:local', model: 'mock' } },
      { to: { providerId: 'codex:local', model: 'mock' } },
    ])
    expect(
      host.calls.filter((c) => ['agent/create', 'agent/send', 'agent/login', 'agent/configure'].includes(c.url)),
    ).toEqual([])
  } finally {
    await host.close()
  }
})

async function activeDirectUrl(host: Awaited<ReturnType<typeof localHost>>) {
  const conversations = (await host.request({ assistant: 'main', method: 'GET', url: 'conversations' })) as {
    conversationId: string
    handoffs?: HandoffStatus[]
  }[]
  const target = conversations.find((c) =>
    c.handoffs?.some((h) => h.to?.conversationId === c.conversationId && h.awaitingMessage),
  )
  expect(target).toBeDefined()
  return 'conversations/' + target!.conversationId
}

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
    const answers = await page.locator('.answer').count()
    await button('发送').click({ timeout: 5000 })
    await expect(page.locator('.answer')).toHaveCount(answers + 1, { timeout: 12000 })
    await expect(page.locator('.answer').last()).toContainText('回复完成', { timeout: 12000 })
    await expect(button('选择会话模型')).toBeEnabled()
  }
  // Exercise desktop IPC. The browser worker must never receive a desktop credential.
  await page.exposeFunction(
    'modelFixture',
    (
      profile: { baseUrl: string; format: string; model: string },
      body: { tools?: { function?: { name: string }; name?: string }[] },
    ) => {
      const url = new URL(profile.baseUrl)
      if (url.origin !== 'https://mock.example.test') throw Error('模型地址不符合预期')
      const path =
        url.pathname +
        (profile.format === 'anthropic'
          ? '/messages'
          : profile.format === 'openai-responses'
            ? '/responses'
            : '/chat/completions')
      requests.push({ path, text: JSON.stringify({ ...body, model: profile.model }) })
      const tool = body.tools?.[0]
      const intent = (tool?.function?.name ?? tool?.name) === 'aria_intent'
      if (!intent && JSON.stringify(body).includes('模拟错误决策'))
        return { choices: [{ finish_reason: 'stop', message: { content: '不应展示的模型原文' } }] }
      const name = intent ? 'aria_intent' : 'aria_finish'
      const input = intent ? { keywords: [], relation: 'new' } : { text: '回复完成' }
      if (path.endsWith('/messages'))
        return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call', name, input }] }
      const fn = { name, arguments: JSON.stringify(input) }
      if (path.endsWith('/responses'))
        return { status: 'completed', output: [{ type: 'function_call', call_id: 'call', ...fn }] }
      return {
        ...(JSON.stringify(body).includes('核对单价') && { usage: { prompt_tokens: 100, completion_tokens: 20 } }),
        choices: [
          { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
        ],
      }
    },
  )
  for (const [name, path, format] of [
    ['甲', 'a', 'openai'],
    ['乙', 'b', 'openai'],
    ['丙', 'c', 'openai-responses'],
    ['丁', 'd', 'anthropic'],
  ] as const) {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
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
      }),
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
  const dialog = page.locator('.dock').getByRole('dialog', { name: '交接预览' })
  await expect(dialog).toContainText('整理旅行计划')
  await expect(dialog).toContainText('未选择目录')
  await expect(dialog).toContainText('新任务默认只读')
  await expect(dialog).toContainText('原任务的审批不沿用')
  await expect(dialog.locator('pre')).toBeHidden()
  await expect(dialog).toContainText('来源 · Aria 直连 · 甲')
  await expect(dialog).toContainText('接收方 · sample · https://mock.example.test/… · 乙')
  await expect(dialog).not.toContainText('旧会话的草稿')
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  const target = page.url()
  expect(target).toBe(source)
  await expect(field).toHaveValue('旧会话的草稿')
  await expect(field).toBeEditable()
  await expect(page.locator('article .user')).toHaveCount(1)
  await expect(page.locator('article .answer')).toHaveCount(1)
  await expect(button('查看原对话')).toHaveCount(0)
  await expect(button('打开新对话')).toHaveCount(0)
  await expect(page.locator('.room .title')).toHaveText('整理旅行计划')
  await page.goto('about:blank')
  await host.restart()
  await page.goto(target)
  await expect(page.locator('.handoff-marker')).toBeVisible()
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
  const confirm = button('确认交接')
  await expect(confirm).toBeEnabled()
  await edit(b.version, changed)
  await confirm.click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('来源或接收方已变化')
  await expect(page.locator('.handoff-scope')).toHaveCount(0)
  await expect(page.locator('.handoff-dialog pre')).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  await expect(page).toHaveURL(source)
  await edit(changed.version, b)
  await button('重新预览').click()
  await expect(page.locator('.handoff-scope')).toBeVisible()
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  const url = await activeDirectUrl(host)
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
    await expect(button('确认交接')).toBeEnabled()
  }
  const initial = requests.length
  await start('丙')
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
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
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toHaveCount(2)
  await expect(page).toHaveURL(middle)
  const last = page.url()
  await page.reload()
  await expect(page.locator('.handoff-marker')).toHaveCount(2)
  await expect(page.locator('article .user')).toHaveCount(2)
  await expect(field).toBeEditable()
  await page.keyboard.press('Meta+k')
  const palette = page.getByRole('dialog', { name: '命令面板' })
  await palette.getByText('正文', { exact: true }).click()
  await palette.getByRole('textbox').fill('整理旅行计划')
  await palette.getByText('搜索正文').click()
  await expect(palette.locator('.command-list button')).toHaveCount(1)
  await palette.locator('.command-list button').click()
  const find = page.getByLabel('查找消息')
  await expect(find).toHaveValue('整理旅行计划')
  await expect(page.locator('.found-message')).toContainText('整理旅行计划')
  await find.fill('接着写')
  await expect(page.locator('.found-message')).toContainText('接着写')
  await page.getByRole('tab', { name: '调用链路' }).click()
  await expect(find).toHaveCount(0)
  await expect(page.locator('.found-message')).toHaveCount(0)
  const panel = page.getByRole('tabpanel', { name: '调用链路' })
  await panel.getByRole('button', { name: '交接', exact: true }).click()
  await expect(panel.locator('.trace-row')).toHaveCount(2)
  await expect(panel.getByRole('button', { name: '打开新对话' })).toHaveCount(0)
  await page.getByRole('tab', { name: '对话', exact: true }).click()
  await expect(page).toHaveURL(last)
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
  await picker.getByRole('button', { name: '自定义…' }).click()
  const high = picker.locator('.effort-grid input[value=high]')
  await expect(high).toBeVisible()
  await high.check()
  await button('交接对话').click()
  await expect(page.getByRole('dialog')).toContainText('推理强度 · high')
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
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
  await dialog.locator('summary').click()
  await dialog.getByRole('checkbox', { name: '近期原话' }).uncheck()
  await expect(summary).not.toContainText('回复完成')
  const text = await summary.textContent()
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  const target = page.url()
  const url = await activeDirectUrl(host)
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
  await picker.getByRole('button', { name: '自定义…' }).click()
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
  await expect(page.locator('article .user')).toHaveCount(2)
  await expect(field).toBeEditable()
})

directTest(
  '首发前可在同一 API 提供方内换模型或只改推理强度，Anthropic 仅收到最后确认的档位',
  async ({ page, direct }) => {
    const { open, button, picker, requests, send, host } = direct
    const before = requests.length
    await open('丁')
    const level = (value: string) => picker.locator('.effort-grid input[value=' + value + ']')
    await picker.getByRole('button', { name: '自定义…' }).click()
    await expect(level('minimal')).toHaveCount(0)
    await level('low').check()
    await button('原地切换').click()
    await expect(level('low')).toBeChecked()
    await button('改为交接').click()
    await expect(level('low')).toBeChecked()
    await button('交接对话').click()
    await button('确认交接').click()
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
    await picker.getByRole('button', { name: '自定义…' }).click()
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
  const original = picker.getByRole('button', { name: /^sample · 本机 · 甲/ })
  await original.click()
  await expect(button('确认切换')).toBeEnabled()
  await picker.getByRole('button', { name: '自定义…' }).click()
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

directTest('交接后双击跨提供方模型先确认，只提交一次，保留草稿和删减后的摘要', async ({ page, direct }) => {
  const { button, field, open, picker, requests, host, send } = direct
  const before = requests.length
  await open('乙')
  await button('交接对话').click()
  const preview = page.getByRole('dialog', { name: '交接预览' })
  await preview.locator('summary').click()
  await preview.getByRole('checkbox', { name: '近期原话' }).uncheck()
  await expect(preview.locator('pre')).not.toContainText('回复完成')
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  const target = page.url()
  await field.fill('尚未发送的内容')
  await button('选择会话模型').click()
  const row = picker.getByRole('button', { name: /alternate · 本机 · 丙/ })
  await row.dblclick({ delay: 50 })
  await expect(preview).toContainText('接收方 · alternate')
  await expect(preview.locator('pre')).not.toContainText('回复完成')
  await expect(preview).not.toContainText('尚未发送的内容')
  expect(host.calls.filter((c) => c.url === 'handoff/start')).toHaveLength(1)
  await button('确认更换接收方').click()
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

directTest('双击另一家 API 提供方先确认原地切换，保留已有消息和草稿，不新建交接', async ({ page, direct }) => {
  const { field, picker, button, requests, host } = direct
  const source = page.url()
  const before = requests.length
  await field.fill('另一家 API 的草稿')
  await button('选择会话模型').click()
  const next = picker.getByRole('button', { name: /sample · 本机 · 乙/ })
  await next.dblclick({ delay: 50 })
  await expect(picker).toBeVisible()
  await expect(next).toHaveAttribute('aria-pressed', 'true')
  await expect(button('确认原地切换')).toBeVisible()
  await expect(button('改为交接')).toBeVisible()
  await expect(picker).toContainText('原地切换会保留历史和会话目录授权。')
  await expect(picker).toContainText('新提供方可能收到已读取的文件内容。')
  await expect(picker).toContainText('后续对话和上下文压缩将使用 sample')
  await expect(picker).toContainText('https://mock.example.test/b')
  await expect(button('选择会话模型')).toHaveAttribute('title', /甲/)
  expect(host.calls.filter((c) => c.url.endsWith('/model'))).toHaveLength(0)
  expect(host.calls.filter((c) => c.url.startsWith('handoff/'))).toHaveLength(0)
  expect(requests).toHaveLength(before)
  await button('确认原地切换').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(button('选择会话模型')).toHaveAttribute('title', /乙/)
  await expect(page).toHaveURL(source)
  await expect(field).toHaveValue('另一家 API 的草稿')
  await expect(page.locator('.answer').last()).toContainText('回复完成')
  await expect(page.locator('.handoff-marker')).toHaveCount(0)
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
  test('旧网关首轮失败双击同名本机模型，确认后等待手动发送 · ' + (draft || '回填原文'), async ({ page }) => {
    const id = randomUUID()
    const gateway = {
      id: 'old',
      name: 'codeProxy',
      baseUrl: 'https://gateway.invalid/v1',
      format: 'openai-responses',
      model: 'mock',
      effort: 'high',
    }
    let bound = !!draft
    let changed = false
    let retried = false
    const view = () => ({
      id,
      title: '整理报告',
      path: '/tmp/mock',
      scratch: true,
      updated: 1,
      status: retried ? 'completed' : 'failed',
      waiting: false,
      approvals: [],
      canResume: false,
      canEditRetry: changed && !retried,
      ...(bound && {
        fileScope: {
          version: 1,
          state: 'selected',
          directories: [{ rootId: 'a', alias: '周报', identity: 'b', path: '' }],
        },
      }),
      canRecover: true,
      runId: 'first',
      revision: (retried ? 3 : changed ? 2 : 1) + (draft && !bound ? 1 : 0),
      profile: 'local',
      model: 'mock',
      entries: retried
        ? [{ id: 'next', kind: 'user', title: '', text: '改写报告' }]
        : [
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
      if (url === 'agent/directory') {
        bound = false
        return view()
      }
      if (url === 'agent/send') {
        retried = true
        return view()
      }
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
      if (draft) {
        await expect(page.locator('.picker-notices')).toContainText('解除目录授权')
        await row.dblclick()
        expect(host.calls.some((c) => c.url === 'agent/recover')).toBe(false)
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: '解除目录授权' }).click()
        await expect(page.getByRole('button', { name: '解除目录授权' })).toHaveCount(0)
        expect(host.calls.filter((c) => c.url === 'agent/directory').map((c) => c.body)).toMatchObject([
          { id, change: { directory: null, confirm: true, version: 1 } },
        ])
        await page.getByRole('button', { name: '选择模型继续' }).click()
        await row.click()
      }
      await expect(page.getByRole('button', { name: '确认切换', exact: true })).toBeEnabled()
      await expect(page.locator('.picker-notices')).toContainText('沿用本机 Codex 配置 · Codex · mock')
      await row.dblclick()
      await expect(page.getByRole('dialog', { name: '选择会话模型' })).toBeVisible()
      expect(host.calls.some((c) => c.url === 'agent/recover')).toBe(false)
      await page.getByRole('button', { name: '确认切换', exact: true }).click()
      await expect(page.getByRole('dialog', { name: '选择会话模型' })).toHaveCount(0)
      await expect(field).toHaveValue(draft)
      expect(host.calls.filter((c) => c.url === 'agent/recover').map((c) => c.body)).toMatchObject([
        { id, revision: draft ? 2 : 1, profile: 'local', settings: { model: '' }, confirm: true },
      ])
      expect(host.calls.filter((c) => c.url === 'agent/send' || c.url.startsWith('handoff/'))).toEqual([])
      const edit = page.locator('.user textarea')
      const editButton = page.getByRole('button', { name: '编辑并重试' })
      if (draft) await editButton.click()
      await expect(edit).toHaveValue('整理报告')
      await edit.fill('取消编辑')
      await edit.press('Escape')
      await expect(field).toHaveValue(draft)
      await editButton.click()
      await expect(edit).toHaveValue('整理报告')
      await edit.fill('改写报告')
      if (draft) await edit.press('Enter')
      else await page.getByRole('button', { name: '重试发送' }).click()
      await expect(page.locator('article .user')).toHaveCount(1)
      await expect(page.locator('article .user')).toHaveText('改写报告')
      await expect(field).toHaveValue(draft)
      expect(host.calls.filter((c) => c.url === 'agent/send').map((c) => c.body)).toMatchObject([
        { text: '改写报告', retryOf: 'first', revision: draft ? 3 : 2 },
      ])
    } finally {
      await host.close()
    }
  })
}

directTest('交接只保留一条侧栏记录，归档、恢复和删除覆盖整段历史', async ({ page, direct }) => {
  const { open, button, host } = direct
  const url = page.url()
  await button('对话详情').click()
  await button('收藏对话').click()
  await open('乙')
  await button('交接对话').click()
  await button('确认交接').click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  await page.setViewportSize({ width: 1200, height: 800 })
  await button('展开侧栏').click()
  const row = page.locator('nav .conversation-row')
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAttribute('data-day', '收藏')
  await button('对话详情').click()
  await button('归档对话').click()
  await expect(row).toHaveCount(0)
  await page.getByRole('button', { name: /已归档/ }).click()
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAttribute('data-day', '收藏')
  await button('对话详情').click()
  await button('取消归档').click()
  await button('最近对话').click()
  await row.locator('button').first().click()
  await expect(page.locator('.handoff-marker')).toBeVisible()
  await expect(page).toHaveURL(url)
  await button('对话详情').click()
  await button('删除对话').click()
  await expect(page.getByRole('dialog')).toContainText('交接前')
  await button('确认删除').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(row).toHaveCount(0)
  expect(
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('aria.history.favorites.'))),
  ).toEqual([])
  expect(await host.request({ assistant: 'main', method: 'GET', url: 'conversations' })).toEqual([])
})
test('无 CLI 时空白旧网关可手动改用直连，保留草稿且不自动发送', async ({ page }) => {
  const id = randomUUID()
  const agent = {
    id,
    title: '空白',
    path: '/tmp/mock',
    scratch: true,
    updated: 1,
    status: 'idle',
    waiting: false,
    approvals: [],
    runId: '',
    canRecover: true,
    canResume: false,
    revision: 1,
    profile: 'local',
    entries: [],
    model: 'mock',
    settings: {
      model: 'mock',
      gateway: { id: 'old', model: 'mock', name: 'old', baseUrl: 'https://example.org/v1', format: 'openai-responses' },
      disabled: [],
    },
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: false, items: [agent] }
    if (url === 'agent/poll') return agent
  })
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '团队入口',
          model: 'mock-chat',
          format: 'openai',
          baseUrl: 'http://127.0.0.1:5103/v1',
          apiKey: 'never-copy-this',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    })
    await page.goto('http://localhost/?agent=' + id)
    await page.locator('.composer textarea').fill('未发的草稿')
    await page.getByRole('button', { name: '选择模型继续' }).click()
    await page.locator('[data-model="mock-chat"]').first().click()
    await page.getByRole('button', { name: '新建直连对话' }).click()
    await expect(page.locator('.composer textarea')).toHaveValue('未发的草稿')
    await expect(page.getByRole('button', { name: '选择会话模型' })).toContainText('mock-chat')
    expect(host.calls.filter((c) => ['agent/send', 'agent/create', 'handoff/start'].includes(c.url))).toEqual([])
  } finally {
    await host.close()
  }
})

directTest('本机调用链路按请求显示当时的模型，切换后刷新不改写旧记录', async ({ page, direct }) => {
  await direct.open('甲', 'alternate')
  await direct.button('确认切换').click()
  await direct.send('再整理一次', 'alternate')
  await page.setViewportSize({ width: 1100, height: 760 })
  // Simulate upgrading an old conversation with no per-request binding before the model switch.
  const url = page.url()
  await page.goto('about:blank')
  await direct.host.restart(async (dir) => {
    const platform = '../packages/assistant-core/dist/platform/'
    const { createPgliteDriver } = await import(platform + 'pglite.js')
    const db = await createPgliteDriver(join(dir, 'postgres'))
    try {
      const updated = await db.base.query(
        `UPDATE model_requests SET manifest=manifest-'localBinding'
         WHERE manifest->>'localBinding'=(SELECT manifest->>'localBinding' FROM model_requests ORDER BY seq LIMIT 1)`,
      )
      expect(updated.affectedRows).toBeGreaterThan(0)
    } finally {
      await db.close()
    }
  })
  await page.goto(url)
  await page.getByRole('tab', { name: '调用链路' }).click()
  const rows = page.locator('.trace-row').filter({ hasText: '决策' })
  const title = page.getByRole('region', { name: '事件详情' }).getByRole('heading')
  await rows.filter({ hasText: 'alternate' }).first().click()
  await expect(title).toHaveText('决策模型 · alternate')
  await page.getByRole('button', { name: /定位 模型 · 决策模型 · sample/ }).click()
  await expect(title).toHaveText('决策模型 · sample')
  const detail = page.getByRole('region', { name: '事件详情' })
  await expect(detail.locator('dd').filter({ hasText: /^sample$/ })).toBeVisible()
  await detail.screenshot({ path: test.info().outputPath('model-detail.png') })
  await expect(rows.filter({ hasText: 'sample' }).first()).toBeVisible()
  const id = new URL(page.url()).searchParams.get('chat')
  const attempts = await direct.host.request({
    assistant: 'main',
    method: 'GET',
    url: 'conversations/' + id + '/requests',
  })
  expect(JSON.stringify(attempts)).not.toMatch(/sample|alternate|mock\.example|test-fixture-key/)
})

test('Mac 测试连接保留 HTTP 失败和网关鉴权错误，不回显服务响应', async ({ page }) => {
  const host = await localHost(page)
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '测试入口',
          model: 'test-model',
          format: 'openai',
          baseUrl: 'https://mock.example.test/v1',
          apiKey: 'test-fixture-key',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    })
    await page.goto('http://localhost/?page=models')
    for (const [status, expected] of [
      [401, 'HTTP 401'],
      [429, 'HTTP 429'],
      [200, '10001'],
    ] as const) {
      await page.evaluate((status) => {
        const core = Reflect.get(window, '__TAURI__').core
        const original = core.invoke
        core.invoke = (cmd: string, args: { output: { send: (data: unknown) => void } }) => {
          if (cmd !== 'model_http') return original(cmd, args)
          args.output.send({ kind: 'response', status, stream: false })
          if (status === 200)
            args.output.send({
              kind: 'data',
              bytes: btoa(JSON.stringify({ Code: 10001, Message: 'APIKEY private-test-detail' })),
            })
          args.output.send({ kind: 'end' })
          return Promise.resolve()
        }
      }, status)
      await page.getByRole('button', { name: '本机测试 测试入口' }).click()
      const alert = page.getByRole('alert')
      await expect(alert).toContainText(expected)
      await expect(alert).not.toContainText('private-test-detail')
    }
  } finally {
    await host.close()
  }
})

directTest('决策模型回复无工具调用时，链路显示具体解析原因，隐藏原文', async ({ page, direct }) => {
  await page.setViewportSize({ width: 1100, height: 760 })
  await direct.field.fill('模拟错误决策')
  await direct.button('发送').click()
  await expect(page.getByText('无法解析模型回复', { exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '任务状态' })).toContainText('无法解析模型回复')
  await page.getByRole('tab', { name: '调用链路' }).click()
  const failed = page.locator('.trace-row').filter({ hasText: '决策' }).filter({ hasText: '失败' })
  await expect(failed).toHaveCount(2)
  await failed.last().click()
  const detail = page.getByRole('region', { name: '事件详情' })
  await expect(detail).toContainText('INVALID_RESPONSE')
  await expect(detail).toContainText('模型未按要求返回工具调用')
  await expect(page.locator('body')).not.toContainText('不应展示的模型原文')
})

directTest('项目任务模式随消息发送，取消选择保留草稿，完成后恢复自动', async ({ page, direct }) => {
  const { field, host, send, button } = direct
  const picker = page.getByRole('dialog', { name: '项目任务模式' })
  await field.fill('修复项目测试失败')
  await openTaskSettings(page)
  await button('项目任务模式，自动').click()
  await expect(picker.getByRole('button', { pressed: true })).toContainText('自动')
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('修复项目测试失败')
  await button('项目任务模式，自动').click()
  await picker.getByRole('button', { name: /^规划/ }).click()
  await expect(button('项目任务模式，规划')).toBeVisible()
  expect(await page.locator('.composer .controls').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await send('修复项目测试失败')
  expect(host.calls.findLast((c) => c.url.endsWith('/messages'))?.body).toMatchObject({ projectMode: 'plan' })
  expect(direct.requests.at(-1)?.text).toContain('本轮只提供方案')
  await openTaskSettings(page)
  await expect(button('项目任务模式，自动')).toBeEnabled()
})

directTest('本机决策请求超时后重试一次，链路保留失败和成功记录', async ({ page, direct }) => {
  const existing = page.url()
  await page.goto('http://localhost/?page=models')
  await direct.button('编辑本机模型 甲').click()
  await page.locator('.model-advanced summary').click()
  await page.getByLabel('模型请求超时（秒）').fill('2')
  await direct.button('保存到本地').click()
  await expect(page.getByLabel('模型请求超时（秒）')).toHaveCount(0)
  await page.goto(existing)
  await expect(page.locator('.answer').last()).toContainText('回复完成')
  await page.evaluate(() => {
    const core = Reflect.get(window, '__TAURI__').core
    const original = core.invoke
    let pending: { id: string; reject: (error: string) => void } | undefined
    let failed = false
    core.invoke = (
      cmd: string,
      args: { id: string; profile?: { timeoutSeconds?: number }; body?: { tools?: { function?: { name: string } }[] } },
    ) => {
      if (cmd === 'cancel_model_http' && pending && args.id === pending.id) {
        pending.reject('cancelled')
        return Promise.resolve()
      }
      if (cmd === 'model_http' && !failed && args.body?.tools?.some((t) => t.function?.name === 'aria_finish')) {
        if (args.profile?.timeoutSeconds !== 2) throw Error('配置未传入原生请求')
        failed = true
        return new Promise((_, reject) => {
          pending = { id: args.id, reject }
        })
      }
      return original(cmd, args)
    }
  })
  await direct.send('检查一次超时重试')
  expect(direct.host.calls.filter((c) => c.url.endsWith('/claim')).at(-1)?.body).toMatchObject({ timeoutSeconds: 2 })
  const id = new URL(page.url()).searchParams.get('chat')
  const attempts = (await direct.host.request({
    assistant: 'main',
    method: 'GET',
    url: 'conversations/' + id + '/requests',
  })) as { status: string; errorCode: string; attempt: number; stepId: string }[]
  const failed = attempts.find((a) => a.errorCode === 'TIMEOUT')
  expect(failed).toMatchObject({ attempt: 1, status: 'failed' })
  expect(attempts.at(-1)).toMatchObject({ stepId: failed?.stepId, attempt: 2, status: 'succeeded' })
  await expect(page.getByRole('button', { name: '重试当前步骤' })).toHaveCount(0)
})

test('排队交接失败后可核对记录并重新选择，草稿不丢失也不自动重发', async ({ page }) => {
  const handoffId = randomUUID()
  let link: HandoffStatus | undefined
  let failed = false
  const host = await localHost(page, ({ url, body }) => {
    if (url === 'handoff/start') {
      const { from } = body as HandoffProposal
      link = {
        handoffId,
        from,
        status: 'pending',
        inline: true,
        strategy: 'summary',
        contextChars: 5,
        truncated: false,
        createdAt: 1,
        updatedAt: 1,
      }
      return link
    }
    if (url === 'handoff/status?id=' + handoffId && link)
      return failed ? { ...link, status: 'failed', updatedAt: 2, code: 'STALE_REVISION' } : link
  })
  try {
    const { button, field, requests, open, picker } = await directProviders(page, host)
    const count = requests.length
    await field.fill('等待时保留的草稿')
    await open('乙')
    await button('交接对话').click()
    await button('确认交接').click()
    await expect(button('取消交接')).toBeEnabled()
    await expect(button('发送')).toBeDisabled()
    failed = true
    await expect(button('重新选择模型')).toBeEnabled()
    await button('查看交接记录').click()
    await expect(page.locator('.trace-detail')).toContainText('交接失败')
    await page.getByRole('tab', { name: '对话', exact: true }).click()
    await button('重新选择模型').click()
    await expect(picker).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(field).toHaveValue('等待时保留的草稿')
    expect(requests).toHaveLength(count)
    expect(host.calls.filter((c) => c.url === 'handoff/start')).toHaveLength(1)
  } finally {
    await host.close()
  }
})

directTest('用量明细按连接冻结单价，缺失不补零，导出不含正文和凭据', async ({ page, direct }) => {
  const { host, send } = direct
  const chat = page.url()
  await page.goto('http://localhost/?page=usage')
  const panel = page.getByRole('region', { name: '模型用量与费用' })
  await expect(panel).toContainText('费用未知')
  await panel.getByText('设置模型单价').click()
  const price = panel.getByRole('group', { name: '甲 · sample', exact: true })
  await price.getByLabel('输入单价').fill('-1')
  await price.getByLabel('输出单价').fill('5')
  await price.getByText('保存单价').click()
  await expect(price.getByRole('alert')).toContainText('非负')
  await price.getByLabel('输入单价').fill('2.5')
  await price.getByText('保存单价').click()
  await expect(price.getByRole('status')).toContainText('已保存')
  await page.goto(chat)
  await expect(page.locator('.answer').first()).toBeVisible()
  await send('核对单价 私密正文')
  await page.goto('http://localhost/?page=usage')
  await expect(panel).toContainText('估算 0.00035 CNY')
  await panel.getByText('设置模型单价').click()
  await price.getByLabel('输入单价').fill('9')
  await price.getByText('保存单价').click()
  await expect(price.getByRole('status')).toContainText('已保存')
  await page.goto(chat)
  await expect(page.locator('.answer')).toHaveCount(2)
  await send('核对单价 第二次')
  await page.setViewportSize({ width: 1100, height: 760 })
  await page.getByRole('tab', { name: '调用链路' }).click()
  await page.locator('.trace-row').filter({ hasText: '决策' }).last().click()
  await expect(page.getByRole('region', { name: '事件详情' })).toContainText('估算 0.001 CNY')
  await page.goto('http://localhost/?page=usage')
  await expect(panel).toContainText('估算 0.001 CNY')
  await expect(panel).toContainText('估算 0.00035 CNY')
  await panel.getByLabel('筛选请求时间').selectOption('1')
  await panel.getByRole('button', { name: '刷新最近 100 笔' }).click()
  await expect(panel.getByRole('button', { name: '刷新最近 100 笔' })).toBeEnabled()
  await expect(panel.getByLabel('筛选请求时间')).toHaveValue('1')
  await panel.locator('summary').filter({ hasText: '对话 · 成功 · 估算 0.001 CNY' }).click()
  await panel.getByRole('button', { name: '只看此对话' }).click()
  await expect(panel).toContainText('估算 0.0027 CNY')
  await panel.getByText('取消对话筛选', { exact: false }).click()
  await page.setViewportSize({ width: 360, height: 780 })
  await panel.getByLabel('筛选请求时间').selectOption('-1')
  const exportButton = panel.getByRole('button', { name: /导出所选明细/ })
  await expect(exportButton).toBeDisabled()
  await panel.getByLabel('开始时间').fill('2100-01-01T00:00')
  await panel.getByLabel('结束时间').fill('2000-01-01T00:00')
  await expect(panel).toContainText('结束时间不能早于开始时间')
  await expect(exportButton).toBeDisabled()
  await panel.getByLabel('开始时间').fill('2000-01-01T00:00')
  await expect(panel).toContainText('已加载的记录中没有匹配项')
  await panel.getByLabel('结束时间').fill('2100-01-01T00:00')
  await expect(exportButton).toBeEnabled()
  await panel.getByLabel('仅费用未知').check()
  await expect(panel).not.toContainText('估算 0.00035 CNY')
  await panel.getByLabel('仅费用未知').uncheck()
  const downloaded = page.waitForEvent('download')
  await panel.getByRole('button', { name: /导出所选明细/ }).click()
  const data = await readFile(await (await downloaded).path(), 'utf8')
  expect(data).not.toMatch(/私密正文|整理旅行计划|回复完成|test-fixture-key|mock.example.test|local:/)
  expect(JSON.parse(data)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        usageState: 'reported',
        estimatedCost: '0.00035',
        price: { input: '2.5', output: '5', currency: 'CNY' },
      }),
      expect.objectContaining({ usageState: 'unknown', estimatedCost: null }),
    ]),
  )
  expect(await host.request({ assistant: 'life', url: 'usage/ledger', method: 'POST', body: {} })).toEqual({
    rows: [],
    more: false,
    prices: [],
  })
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
})

directTest('单条消息保存为模板，重名不覆盖，再次打开可填参数且不发送', async ({ page, direct }) => {
  const { host, button, requests, field } = direct
  const count = requests.length
  await field.fill('输入框草稿')
  await page.setViewportSize({ width: 360, height: 740 })
  const user = page.locator('.user-actions').getByRole('button', { name: '保存为模板或项目记忆' })
  await user.click()
  const dialog = page.getByRole('dialog', { name: '保存消息' })
  const content = dialog.getByLabel('保存内容')
  await expect(content).toHaveValue('整理旅行计划')
  await expect(button('项目记忆')).toBeDisabled()
  await expect(button('保存模板')).toBeDisabled()
  await dialog.getByLabel('模板名称').fill('旅行计划')
  await content.fill('安排{{地点')
  await expect(dialog.getByRole('alert')).toContainText('参数')
  await expect(button('保存模板')).toBeDisabled()
  await content.fill('安排杭州的行程')
  await content.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 4))
  await button('插入参数').click()
  await expect(content).toHaveValue('安排{{参数1}}的行程')
  await expect(content).toBeFocused()
  await expect
    .poll(() => content.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd)))
    .toBe('参数1')
  await page.keyboard.insertText('地点')
  await expect(content).toHaveValue('安排{{地点}}的行程')
  await expect(dialog).toContainText('使用时填写 · 地点')
  await dialog.screenshot({ animations: 'disabled', path: test.info().outputPath('save-template.png') })
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button('保存模板').click()
  await expect(dialog.getByRole('status')).toContainText('已保存')
  await button('打开模板').click()
  await expect(page.getByLabel('阶段 1 指令')).toHaveValue('安排{{地点}}的行程')
  await expect(page.getByLabel('阶段 1 指令')).toBeFocused()
  await button('关闭任务中心').click()
  await expect(field).toHaveValue('输入框草稿')
  await page.locator('.answer').getByRole('button', { name: '保存为模板或项目记忆' }).click()
  await expect(content).toHaveValue('回复完成')
  await dialog.getByLabel('模板名称').fill('旅行计划')
  await button('保存模板').click()
  await expect(dialog.getByRole('alert')).toContainText('重名')
  await expect(content).toHaveValue('回复完成')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.answer').getByRole('button', { name: '保存为模板或项目记忆' })).toBeFocused()
  await expect(field).toHaveValue('输入框草稿')
  const stored = await host.request({ assistant: 'main', url: 'workflows', method: 'GET' })
  expect(stored).toMatchObject({
    runs: [],
    templates: [
      {
        name: '旅行计划',
        version: 1,
        stages: [{ role: 'execute', skill: '', confirm: true, needs: [], prompt: '安排{{地点}}的行程' }],
      },
    ],
  })
  expect(JSON.stringify(stored)).not.toMatch(/输入框草稿|回复完成|整理旅行计划|mock.example|local:/)
  expect(await host.request({ assistant: 'life', url: 'workflows', method: 'GET' })).toMatchObject({ templates: [] })
  await page.reload()
  await button('展开侧栏').click()
  await button('任务').click()
  await button('新建任务').click()
  await page.locator('summary').filter({ hasText: '我的模板' }).click()
  await button('旅行计划').click()
  await expect(page.getByLabel('阶段 1 指令')).toHaveValue('安排{{地点}}的行程')
  await page.getByLabel('参数 · 地点').fill('杭州')
  await expect(button('创建任务并预览')).toBeDisabled()
  expect(requests).toHaveLength(count)
})
