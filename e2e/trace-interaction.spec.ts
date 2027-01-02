import { expect, test } from '@playwright/test'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { localHost } from './local-host.js'
import { readModelResponse } from '../packages/ui/src/local-response.js'

test('桌面直连按实际请求串联用户输入、模型思考、工具往返和用户收到的回复', async ({ page }, info) => {
  const host = await localHost(page)
  const sent: unknown[] = []
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '本机测试',
          model: 'deepseek-flash',
          format: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'never-display-this',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    })
    const plugins = await host.request({ assistant: 'main', method: 'GET', url: 'plugins' })
    if (!plugins.plugins.find((p: { id: string }) => p.id === 'clock').enabled)
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'plugins',
        body: { id: 'clock', enabled: true, revision: plugins.revision },
      })
    await page.exposeFunction(
      'modelFixture',
      (
        _: unknown,
        body: {
          tools: { function: { name: string } }[]
          messages: { role: string }[]
        },
      ) => {
        sent.push(body)
        const names = body.tools.map((t) => t.function.name)
        const intent = names.includes('aria_intent')
        const finish = body.messages.some((m) => m.role === 'tool')
        const name = intent ? 'aria_intent' : finish ? 'aria_finish' : names.find((n) => !n.startsWith('aria_'))
        const args = intent
          ? { relation: 'new', keywords: ['时间'] }
          : finish
            ? { text: '已核对上海时间。' }
            : { city: '上海' }
        return {
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                reasoning_content: intent
                  ? '根据提问判断时钟意图'
                  : finish
                    ? '核对工具的时区与用户所在城市。'
                    : '查询上海当地时间。',
                tool_calls: [{ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
              },
            },
          ],
          usage: { prompt_tokens: 130, completion_tokens: 22 },
        }
      },
    )
    await page.goto('http://localhost/')
    await page.getByRole('button', { name: '选择会话模型' }).click()
    await page
      .locator('.picker-list')
      .getByRole('button', { name: /本机测试/ })
      .click()
    await page.getByRole('button', { name: '选用模型', exact: true }).click()
    await expect(page.locator('.provider-picker')).toBeHidden()
    const input = page.getByRole('textbox', { name: '发送消息' })
    const query = '上海现在几点了？'
    await input.fill(query)
    await input.press('Enter')
    await expect(page.locator('.answer:not(.streaming)').last()).toContainText('已核对上海时间。')
    expect(sent).toHaveLength(3)
    expect(JSON.stringify(sent)).not.toContain('查询上海当地时间。')
    await expect(page.locator('body')).not.toContainText('核对工具的时区')
    const loads = () => host.calls.filter((c) => c.url.includes('/requests/'))
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const detail = panel.getByRole('region', { name: '事件详情' })
    const kind = (name: string) =>
      panel.getByRole('group', { name: '筛选记录类型' }).getByRole('button', { name, exact: true })
    const tab = (name: string) => detail.getByRole('button', { name, exact: true })
    await kind('交互').click()
    const rows = panel.locator('.trace-row')
    await expect(rows.locator('.trace-kind')).toHaveText(['用户', '模型', '模型', '工具', '模型', '回复'])
    await expect(panel.locator('.trace-stats')).toContainText('1 次工具调用 · 3 次模型请求')
    expect(loads()).toHaveLength(0)
    const models = rows.filter({ hasText: '决策模型' })
    await models.last().click()
    await expect(detail).toContainText('核对工具的时区与用户所在城市。')
    await expect(detail).toContainText(query)
    await expect(detail).toContainText('已核对上海时间。')
    await expect(detail).toContainText('工具返回 · clock.now')
    await expect(detail).not.toContainText('never-display-this')
    await panel.screenshot({ path: info.outputPath('trace.png') })
    await tab('思考').click()
    await expect(detail).not.toContainText('已核对上海时间。')
    await tab('输出').click()
    await expect(detail).toContainText('已核对上海时间。')
    await tab('输入').click()
    await expect(detail).toContainText(query)
    expect(loads()).toHaveLength(1)
    await detail.getByRole('button', { name: /工具返回 · clock.now/ }).click()
    await expect(tab('结果')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('Asia/Shanghai')
    await models.first().click()
    await expect(detail).toContainText('查询上海当地时间。')
    await detail.getByRole('button', { name: /调用工具 · clock.now/ }).click()
    await expect(tab('参数')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('"city": "上海"')
    await rows.filter({ hasText: '意图模型' }).click()
    await expect(detail).toContainText('关键词 · 时间')
    await kind('思考').click()
    await expect(rows).toHaveCount(3)
    await page.setViewportSize({ width: 375, height: 760 })
    await rows.last().click()
    await expect(tab('思考')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('核对工具的时区')
    await tab('概览').click()
    await panel.screenshot({ path: info.outputPath('trace-mobile.png') })
    expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await tab('返回列表').click()
    await kind('全部').click()
    const search = panel.getByRole('searchbox')
    await search.fill('已核对上海时间')
    await expect(rows).toHaveCount(1)
    await rows.click()
    await expect(detail).toContainText('已核对上海时间。')
    await expect(detail).toContainText('deepseek-flash')
    await detail.getByRole('button', { name: /定位到第 1 轮对话/ }).click()
    await expect(page.locator('.answer[data-find="2"]')).toBeFocused()
    await page.reload()
    await page.getByRole('tab', { name: '调用链路' }).click()
    await kind('思考').click()
    await rows.first().click()
    await expect(detail).toContainText('根据提问判断时钟意图')
    expect(sent).toHaveLength(3)
  } finally {
    await host.close()
  }
})

test('本机 Responses 转发仅保留显示摘要，丢弃加密字段、签名和非摘要事件', async () => {
  const events = [
    { type: 'response.reasoning_text.delta', delta: 'private raw' },
    {
      type: 'response.reasoning_summary_text.delta',
      delta: '分片',
      output_index: 0,
      summary_index: 0,
      signature: 'private',
    },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            encrypted_content: 'private',
            content: ['private'],
            summary: [
              { type: 'summary_text', text: '确认摘要', signature: 'private' },
              { type: 'other', text: 'private' },
            ],
          },
          { type: 'reasoning', summary: 'private' },
        ],
      },
    },
  ]
  const response = new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
  let text = ''
  await readModelResponse(response.body!, true, 'openai-responses', (_status, data) => {
    text += data
  })
  expect(text).toContain('分片')
  expect(text).toContain('确认摘要')
  expect(text).not.toContain('private')
})

test('直连转发允许公开思考文本，排除隐藏块、签名和供应商的额外推理元数据', async () => {
  for (const [format, reply] of [
    [
      'openai',
      {
        choices: [
          {
            message: {
              reasoning_content: '公开内容',
              reasoning_details: [{ data: 'private' }],
              tool_calls: [
                {
                  id: 'tool',
                  type: 'function',
                  function: { name: 'aria_finish', arguments: '{}', signature: 'private' },
                  extra_content: { thought_signature: 'private' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 3, extra: 'private' },
      },
    ],
    [
      'anthropic',
      {
        content: [
          { type: 'thinking', thinking: '公开内容', signature: 'private' },
          { type: 'redacted_thinking', data: 'private' },
          { type: 'tool_use', input: {}, name: 'aria_finish', id: 'tool', signature: 'private' },
        ],
      },
    ],
  ] as const) {
    let text = ''
    await readModelResponse(Response.json(reply).body!, false, format, (_status, data) => {
      text += data
    })
    expect(text).toContain('公开内容')
    expect(text).toContain('aria_finish')
    expect(text).not.toContain('private')
  }
})

test('Codex 模型按当时的回合展示公开摘要、指令与执行输出，不虚构原生请求数', async ({ page }, info) => {
  const id = '549c8deb-0715-4291-9ed9-ac54514a2776'
  const turnId = 'turn'
  const agent = {
    id,
    title: '检查项目',
    model: 'another-model',
    runId: 'u',
    status: 'completed',
    path: '',
    revision: 1,
    updated: 1000,
    waiting: false,
    approvals: [],
    entries: [
      { id: 'u', turnId, turnModel: 'model-at-start', kind: 'user', text: '核实测试结果', title: '' },
      { id: 'a', turnId, kind: 'reasoning', text: '先检查工作区测试。', title: '思考摘要', status: 'completed' },
      { id: 'cmd', turnId, kind: 'command', title: 'pnpm test', text: '3 passed', status: '退出码 0' },
      { id: 'b', turnId, kind: 'reasoning', text: '核对 3 条测试回执。', title: '思考摘要', status: 'completed' },
      {
        id: 'child',
        turnId,
        agent: 'subagent',
        kind: 'answer',
        title: 'Codex',
        text: '子代理报告',
        status: 'completed',
      },
      { id: 'finish', turnId, kind: 'answer', title: 'Codex', text: '本次验证已通过。', status: 'completed' },
    ],
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [agent] }
    if (url === 'agent/poll') return agent
    if (url === 'agent/models') return { provider: 'mock', models: [] }
  })
  try {
    await page.goto('http://localhost/?agent=' + id)
    await expect(page.getByRole('tabpanel', { name: '对话', exact: true })).not.toContainText('先检查工作区测试')
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const detail = panel.getByRole('region', { name: '事件详情' })
    const button = (name: string) => detail.getByRole('button', { name, exact: true })
    await expect(panel.locator('.trace-stats')).toContainText('1 次工具调用')
    await expect(panel.locator('.trace-stats')).not.toContainText('次模型请求')
    await panel.getByRole('button', { name: '模型', exact: true }).click()
    await panel.locator('.trace-row').filter({ hasText: 'model-at-start' }).click()
    await expect(detail.locator('.trace-text > div')).toHaveText([
      '核实测试结果',
      '先检查工作区测试。',
      '核对 3 条测试回执。',
      '本次验证已通过。',
    ])
    await expect(detail).not.toContainText(/子代理报告|another-model/)
    await panel.screenshot({ path: info.outputPath('codex-trace.png') })
    await button('思考').click()
    await expect(detail.locator('.trace-text > div')).toHaveText(['先检查工作区测试。', '核对 3 条测试回执。'])
    await button('输出').click()
    await detail.getByRole('button', { name: /调用工具 · pnpm/ }).click()
    await expect(button('参数')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('pnpm test')
    await expect(detail).not.toContainText('3 passed')
    await button('结果').click()
    await expect(detail).toContainText('3 passed')
    await expect(detail).not.toContainText('pnpm test')
    await detail.getByRole('button', { name: /Codex 回合 · model-at-start/ }).click()
    await button('输入').click()
    await detail.getByRole('button', { name: /工具返回 · pnpm test/ }).click()
    await expect(button('结果')).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('3 passed')
  } finally {
    await host.close()
  }
})

test('交接前后同编号消息按各自会话读取，明细可重试，旧请求不补查', async ({ page }) => {
  const before = 'c79e4a69-86c5-4209-9c97-f98e9fa66ac0'
  const after = '971088c1-10c8-44f6-8e5f-d35bcc24a83a'
  const link = {
    handoffId: 'transfer',
    inline: true,
    status: 'departed',
    strategy: 'summary',
    from: { engine: 'direct', conversationId: before },
    to: { engine: 'direct', conversationId: after },
    createdAt: 80,
    updatedAt: 90,
    contextChars: 10,
    truncated: false,
  }
  const time = (ms: number) => new Date(ms).toISOString()
  let retry = false
  const host = await localHost(page, ({ url }) => {
    if (url === 'conversations') return [{ conversationId: after, title: '交接记录', handoffs: [link] }]
    if (url.startsWith('conversations/' + after + '/poll'))
      return new Promise((resolve) => setTimeout(() => resolve({ page: [], notices: [], mark: 'ready' }), 250))
    if (url === 'conversations/' + before + '/requests/same') {
      if (retry) return { reasoning: { kind: 'summary', text: '核对原会话的数据。' } }
      retry = true
      throw Error('UNAVAILABLE')
    }
    for (const id of [before, after]) {
      const previous = id === before
      const name = previous ? '交接前' : '交接后'
      const path = 'conversations/' + id
      if (url === path + '/audit') return []
      if (url === path + '/requests')
        return [
          {
            requestId: 'same',
            stepId: 's',
            attempt: 1,
            purpose: 'decision',
            status: 'succeeded',
            action: 'finish',
            profileId: 'fixture',
            destination: 'local',
            model: name + '模型',
            startedAt: time(40),
            durationMs: 10,
            hasTrace: previous,
            reasoningKind: previous ? 'summary' : null,
            messageSeqs: [1, 2, 3],
            resultRefs: [{ callId: 'missing', attempt: 1 }],
            toolVersions: [],
          },
        ]
      if (url === path)
        return {
          handoffs: [link],
          task: null,
          lastEventSeq: 3,
          messages: ['第一问', '第一答', '第二问', '第二答'].map((suffix, i) => ({
            role: i % 2 ? 'assistant' : 'user',
            content: name + suffix,
            seq: i + 1,
            time: time([1, 2, 3, 60][i]!),
          })),
          events: [
            { type: 'turn.started', seq: 1, taskId: 't', time: time(3), data: { through: 3 } },
            { type: 'step.started', seq: 2, stepId: 's', taskId: 't', time: time(4), data: { phase: 'decision' } },
            {
              type: 'step.completed',
              seq: 3,
              stepId: 's',
              taskId: 't',
              time: time(55),
              data: { action: 'finish', messageSeq: 4, requestId: 'same' },
            },
          ],
        }
    }
  })
  try {
    await page.goto('http://localhost/?chat=' + after)
    await expect(page.locator('.handoff-marker')).toHaveCount(1)
    await page.getByRole('tab', { name: '调用链路' }).click()
    const panel = page.getByRole('tabpanel', { name: '调用链路' })
    const rows = panel.locator('.trace-row')
    const detail = panel.getByRole('region', { name: '事件详情' })
    const loads = () => host.calls.filter(({ url }) => url.includes('/requests/')).map(({ url }) => url)
    await panel.getByRole('button', { name: '交互', exact: true }).click()
    await rows.filter({ hasText: '交接后模型' }).click()
    await expect(detail).toContainText('本次请求没有可展示的思考记录')
    await expect(detail).toContainText('交接后第二答')
    await expect(detail).not.toContainText('交接前')
    expect(loads()).toEqual([])
    await rows.filter({ hasText: '交接前模型' }).click()
    await expect(detail.getByRole('alert')).toContainText('模型明细加载失败')
    await detail.getByRole('button', { name: '重新加载' }).click()
    await expect(detail).toContainText('核对原会话的数据。')
    await expect(detail).toContainText('交接前第二问')
    await expect(detail).toContainText('交接前第二答')
    await expect(detail).not.toContainText('交接后')
    await expect(detail).not.toContainText('交接前第一问')
    await detail.getByText('引用消息 · 2 条').click()
    await expect(detail).toContainText('交接前第一问')
    await detail.getByRole('button', { name: '输入', exact: true }).click()
    await expect(detail).toContainText('交接前第一答')
    await expect(detail).toContainText('第 1 条工具返回不可用')
    await expect(detail).not.toContainText('正在读取模型明细')
    expect(loads()).toEqual(Array(2).fill('conversations/' + before + '/requests/same'))
    await rows.filter({ hasText: '交接前第二答' }).click()
    await expect(detail).toContainText('交接前模型')
    await expect(detail).not.toContainText('交接后模型')
    await detail.getByRole('button', { name: '定位到第 2 轮对话' }).click()
    await expect(page.locator('.answer[data-find="' + before + ':4"]')).toBeFocused()
  } finally {
    await host.close()
  }
})
