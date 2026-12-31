import { expect, test } from '@playwright/test'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { localHost } from './local-host.js'

test('工作流 · 三个接收方只读取指定依赖，后台完成后可重新打开', async ({ page }) => {
  const host = await localHost(page)
  const calls: { model: string; body: string }[] = []
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '流程入口',
          model: 'planner',
          format: 'openai',
          baseUrl: 'http://127.0.0.1:5103/v1',
          apiKey: 'private-key',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
        models: [{ model: 'writer' }, { model: 'critic' }],
      }),
    })
    await page.exposeFunction('modelFixture', (p: { model: string }, body: unknown) => {
      calls.push({ model: p.model, body: JSON.stringify(body) })
      return {
        choices: [{ message: { content: p.model + '-answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }
    })
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('工作流').click()
    await button('新建工作流').click()
    await page.getByLabel('参数 · 目标').fill('独立样例')
    for (let i = 0; i < 3; i++)
      await page
        .getByLabel('接收模型')
        .nth(i)
        .selectOption({ index: i + 1 })
    for (const i of [1, 2]) await page.getByLabel('执行前确认').nth(i).uncheck()
    await button('另存模板').click()
    await expect(page.getByText('模板已保存。')).toBeVisible()
    await button('创建任务并预览').click()
    await expect(button('确认发送并执行')).toBeVisible()
    expect(calls).toHaveLength(0)
    await button('确认发送并执行').click()
    await button('关闭工作流').click()
    await button('收起侧栏').click()
    await expect.poll(() => calls.length, { timeout: 18000 }).toBe(3)
    expect(calls.map((c) => c.model)).toEqual(['planner', 'writer', 'critic'])
    expect(calls[1]!.body).toContain('planner-answer')
    expect(calls[2]!.body).toContain('writer-answer')
    expect(calls[2]!.body).not.toContain('planner-answer')
    expect(calls.every((c) => !c.body.includes('tools') && !c.body.includes('private-key'))).toBe(true)
    await page.reload()
    await button('工作流').click()
    await expect(page.getByText('已完成 · 3/3')).toBeVisible()
    await expect(page.getByText(/48 Token/)).toBeVisible()
    await page.getByText(/我的模板 · 1/).click()
    await button('导出 JSON').click()
    const raw = await page.getByLabel('模板 JSON').inputValue()
    expect(raw).not.toMatch(/独立样例|private-key|planner-answer|127.0.0.1/)
    await button('导入编辑').click()
    await expect(page.getByLabel('参数 · 目标')).toHaveValue('')
  } finally {
    await host.close()
  }
})

test('技能阶段经独立会话调用时钟，下一阶段需再次确认', async ({ page }) => {
  const host = await localHost(page)
  let used = false
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '工具入口',
          model: 'clock-agent',
          format: 'openai',
          baseUrl: 'http://127.0.0.1:5103/v1',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    })
    const panel = await host.request({ assistant: 'main', method: 'GET', url: 'plugins' })
    if (!panel.plugins.find((p: { id: string }) => p.id === 'clock').enabled)
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'plugins',
        body: { id: 'clock', enabled: true, revision: panel.revision },
      })
    await page.exposeFunction('modelFixture', (_: unknown, body: { tools: { function: { name: string } }[] }) => {
      const names = body.tools.map((t) => t.function.name)
      const intent = names.includes('aria_intent')
      const name = intent ? 'aria_intent' : used ? 'aria_finish' : names.find((n) => !n.startsWith('aria_'))
      const args = intent ? { relation: 'new', keywords: [] } : used ? { text: '时间已读取' } : { city: '上海' }
      if (!intent) used = true
      return {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [{ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 5 },
      }
    })
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('工作流').click()
    await button('新建工作流').click()
    await button('移除末阶段').click()
    await page.getByLabel('阶段 1 角色').selectOption('skill')
    await page.getByRole('combobox', { name: '技能', exact: true }).selectOption('clock.city', { timeout: 6000 })
    await page.getByLabel('阶段 1 指令').fill('查询上海现在几点')
    await page.getByLabel('参数 · 目标').fill('时间报告')
    for (let i = 0; i < 2; i++) await page.getByLabel('接收模型').nth(i).selectOption({ index: 1 })
    await button('创建任务并预览').click()
    await button('确认发送并执行').click()
    await expect(page.getByText('待确认 · 1/2')).toBeVisible({ timeout: 15000 })
    expect(used).toBe(true)
    await expect(page.getByText(/时间已读取/).last()).toBeVisible()
    const { runs } = await host.request({ assistant: 'main', method: 'GET', url: 'workflows' })
    const snapshot = await host.request({
      assistant: 'main',
      method: 'GET',
      url: 'conversations/' + runs[0].results[0].conversation,
    })
    expect(
      snapshot.events.some(
        (e: { type: string; data: { toolId: string; status: string } }) =>
          e.type === 'tool.result' && e.data.toolId === 'clock.now' && e.data.status === 'succeeded',
      ),
    ).toBe(true)
  } finally {
    await host.close()
  }
})

for (const choice of ['once', 'deny'])
  test('技能阶段等待真实扩展审批 · ' + choice, async ({ page }) => {
    const host = await localHost(page)
    const call = (url: string, body?: unknown) =>
      host.request({ assistant: 'main', method: body ? 'POST' : 'GET', url, body })
    try {
      const draft = draftFixture({
        profile: {
          name: '审批入口',
          model: 'agent',
          format: 'openai',
          baseUrl: 'http://127.0.0.1:5103/v1',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      })
      await call('drafts', draft)
      const config = {
        name: '统计字数',
        kind: 'script',
        target: 'function run({text}){return {count:text.length}}',
        keywords: [],
        instructions: '统计字数',
        args: [],
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      }
      const ext = await call('extensions', { action: 'save', revision: 0, config, confirm: false })
      await call('extensions', { action: 'toggle', revision: 1, key: ext.items[0].key, enabled: true })
      const policy = await call('devices')
      if (!policy.permissionsEnabled)
        await call('devices/change', { kind: 'permissions', enabled: true, revision: policy.revision })
      const skill = (await call('workflows/skills')).find((s: { name: string }) => s.name === config.name).id
      const target = { binding: 'local:' + draft.next.binding, version: draft.next.version, label: 'agent', rate: 0 }
      const run = (
        await call('workflows', {
          action: 'start',
          template: {
            version: 1,
            name: '测试审批',
            stages: [{ role: 'skill', skill, needs: [], confirm: true, prompt: '统计字数 abc' }],
          },
          values: {},
          minutes: 0,
          cost: 0,
          tokens: 0,
          targets: [target],
        })
      ).runs[0]
      let used = false
      await page.exposeFunction(
        'modelFixture',
        (_: unknown, body: { tools: { function: { name: string; description: string } }[] }) => {
          const tools = body.tools.map((t) => t.function)
          const intent = tools[0]?.name === 'aria_intent'
          const name = intent
            ? 'aria_intent'
            : used
              ? 'aria_finish'
              : tools.find((t) => t.description.startsWith(config.name))?.name
          const args = intent ? { relation: 'new', keywords: [] } : used ? { text: '结果为三' } : { text: 'abc' }
          if (!intent) used = true
          return {
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  tool_calls: [{ type: 'function', id: 'test', function: { name, arguments: JSON.stringify(args) } }],
                },
              },
            ],
          }
        },
      )
      await page.goto('http://localhost/')
      await page.getByRole('button', { name: '工作流', exact: true }).click()
      await page.getByRole('button', { name: '确认发送并执行' }).click()
      await expect(page.getByText(/请打开阶段对话处理授权/)).toBeVisible({ timeout: 15000 })
      await page.getByRole('button', { name: '关闭工作流' }).click()
      await page.keyboard.press('Control+k')
      const palette = page.getByRole('dialog', { name: '命令面板' })
      await palette.getByRole('button', { name: '后台任务', exact: true }).click()
      await palette.getByLabel('筛选任务状态').selectOption('待处理')
      await palette.getByRole('button', { name: /测试审批 工作流/ }).click()
      await expect(page.locator('[data-flow="' + run.id + '"]')).toBeFocused()
      expect((await call('extensions')).logs).toEqual([])
      const state = (await call('workflows')).runs[0]
      expect(state.id).toBe(run.id)
      const url = 'conversations/' + state.conversation
      const card = (await call(url)).task.permission
      await call(url + '/permission', {
        actionId: crypto.randomUUID(),
        choice,
        revision: card.revision,
        requestId: card.requestId,
      })
      await expect(page.getByText(choice === 'once' ? '已完成 · 1/1' : '待核对 · 0/1')).toBeVisible({ timeout: 15000 })
      expect((await call('extensions')).logs).toHaveLength(choice === 'once' ? 1 : 0)
    } finally {
      await host.close()
    }
  })

test('窄窗跨协议执行，预算阻止评审，调整后仅发送一次', async ({ page }) => {
  const host = await localHost(page)
  const calls: string[] = []
  try {
    for (const format of ['anthropic', 'openai-responses']) {
      const draft = draftFixture({
        profile: {
          name: format,
          format,
          model: format,
          baseUrl: 'http://127.0.0.1:5103/v1',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      })
      await host.request({ assistant: 'main', method: 'POST', url: 'drafts', body: draft })
    }
    await page.exposeFunction('modelFixture', (profile: { format: string }, body: Record<string, unknown>) => {
      calls.push(profile.format)
      expect(body).not.toHaveProperty('tools')
      const usage = { input_tokens: 60, output_tokens: 40 }
      if (profile.format === 'anthropic')
        return { content: [{ type: 'text', text: '示例计划' }], stop_reason: 'end_turn', usage }
      expect(JSON.stringify(body.input)).toContain('示例计划')
      expect(body.store).toBe(false)
      return {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '评审通过' }] }],
        usage,
      }
    })
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('工作流').click()
    await page.setViewportSize({ width: 375, height: 720 })
    await button('新建工作流').click()
    await button('移除末阶段').click()
    await page.getByLabel('阶段 2 角色').selectOption('review')
    await page.getByLabel('执行前确认').nth(1).uncheck()
    await page.getByLabel('参数 · 目标').fill('跨协议')
    for (const [i, name] of ['anthropic', 'openai-responses'].entries()) {
      const model = page.getByLabel('接收模型').nth(i)
      await model.selectOption({ label: name + ' · ' + name + ' · http://127.0.0.1:5103/v1' })
    }
    await page.getByLabel('Token 上限', { exact: true }).fill('100')
    expect(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('创建任务并预览').click()
    await expect(page.getByText('确认后还会自动发送 1 个阶段')).toBeVisible()
    await button('确认发送并执行').click()
    await expect(page.getByText('已达到 Token 上限')).toBeVisible()
    expect(calls).toEqual(['anthropic'])
    await button('调整预算').click()
    await page.getByLabel('Token 上限', { exact: true }).fill('300')
    await button('保存预算').click()
    await button('恢复调度').click()
    await expect(page.getByText('已完成 · 2/2')).toBeVisible()
    expect(calls).toEqual(['anthropic', 'openai-responses'])
  } finally {
    await host.close()
  }
})
