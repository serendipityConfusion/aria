import { expect, test } from '@playwright/test'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { localHost } from './local-host.js'

test('工作流 · 三个接收方只读取指定依赖，后台完成后可重新打开', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'desktop/settings/overview')
      return { phase: 'online', version: '0.2.28', folderCount: 0, boundCount: 0 }
  })
  const calls: { model: string; body: string }[] = []
  let finishPlanning!: () => void
  const planning = new Promise<void>((resolve) => {
    finishPlanning = resolve
  })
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
    await page.exposeFunction('modelFixture', async (p: { model: string }, body: unknown) => {
      calls.push({ model: p.model, body: JSON.stringify(body) })
      if (p.model === 'planner') await planning
      return {
        choices: [{ message: { content: p.model + '-answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }
    })
    await page.addInitScript(() => Object.assign(window, { __ARIA_DESKTOP__: true }))
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('任务').click()
    await button('新建任务').click()
    await button('使用三阶段示例').click()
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
    await expect.poll(() => calls.length).toBe(1)
    await button('关闭任务中心').click()
    await button('收起侧栏').click()
    await page.keyboard.press('Meta+,')
    await expect(page.locator('.settings-home')).toBeVisible()
    finishPlanning()
    await expect.poll(() => calls.length, { timeout: 18000 }).toBe(3)
    await button('返回对话').click()
    await expect(page.locator('.settings-home')).toHaveCount(0)
    expect(calls.map((c) => c.model)).toEqual(['planner', 'writer', 'critic'])
    expect(calls[1]!.body).toContain('planner-answer')
    expect(calls[2]!.body).toContain('writer-answer')
    expect(calls[2]!.body).not.toContain('planner-answer')
    expect(calls.every((c) => !c.body.includes('tools') && !c.body.includes('private-key'))).toBe(true)
    await page.reload()
    await button('任务').click()
    await page.getByRole('button', { name: /方案与独立评审.*已完成/ }).click()
    await expect(page.getByText('已完成 · 3/3')).toBeVisible()
    await expect(page.getByText(/48 Token/)).toBeVisible()
    await button('返回任务列表').click()
    await button('新建任务').click()
    await page.getByText(/我的模板 · 1/).click()
    await button('导出 JSON').click()
    const raw = await page.getByLabel('模板 JSON').inputValue()
    expect(raw).not.toMatch(/独立样例|private-key|planner-answer|127.0.0.1/)
    await button('导入编辑').click()
    await expect(page.getByLabel('参数 · 目标')).toHaveValue('')
  } finally {
    finishPlanning()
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
    await button('任务').click()
    await button('新建任务').click()
    await button('使用三阶段示例').click()
    await page.getByLabel('阶段数量').selectOption('2')
    await button('确认调整').click()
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
      await page.getByRole('button', { name: '任务', exact: true }).click()
      await page.getByRole('button', { name: /测试审批.*待确认/ }).click()
      await page.getByRole('button', { name: '确认发送并执行' }).click()
      await expect(page.getByText(/请打开阶段对话处理授权/)).toBeVisible({ timeout: 15000 })
      await page.getByRole('button', { name: '关闭任务中心' }).click()
      await expect(page.getByRole('button', { name: '任务', exact: true })).toHaveAccessibleDescription('1 项待处理')
      await page.keyboard.press('Control+k')
      const palette = page.getByRole('dialog', { name: '命令面板' })
      await palette.getByRole('button', { name: '任务', exact: true }).click()
      await palette.getByLabel('筛选任务状态').selectOption('待处理')
      await expect(palette.locator('.command-list button')).toHaveCount(1)
      await palette.getByRole('button', { name: /测试审批 多步骤/ }).click()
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
    await button('任务').click()
    await page.setViewportSize({ width: 375, height: 720 })
    await button('新建任务').click()
    await button('使用三阶段示例').click()
    await page.getByLabel('阶段数量').selectOption('2')
    await button('确认调整').click()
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

test('工作流 · 中间与最终阶段人工验收，退回只重做本阶段，重开不丢结果', async ({ page }) => {
  const host = await localHost(page)
  const calls: string[] = []
  const first = '旧版本 · 缺少图'
  const revised = '第二版\n~~~mermaid\nflowchart LR\n A[提案] --> B[发布]\n~~~'
  const answers = ['已完成计划', first, revised, '已按目标核对']
  try {
    await host.request({
      assistant: 'main',
      method: 'POST',
      url: 'drafts',
      body: draftFixture({
        profile: {
          name: '验收测试',
          model: 'demo',
          format: 'openai',
          baseUrl: 'http://127.0.0.1:5103/v1',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    })
    await page.exposeFunction('modelFixture', (_: unknown, body: unknown) => {
      calls.push(JSON.stringify(body))
      return {
        choices: [{ message: { content: answers[calls.length - 1] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }
    })
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const modal = page.getByRole('dialog', { name: '任务中心' })
    await button('任务').click()
    await button('新建任务').click()
    await button('使用三阶段示例').click()
    await page.getByLabel('模板名称').fill('产品发布')
    await page.getByLabel('阶段 2 验收要求').fill('是否给出{{交付物}}和依据？')
    await page.getByLabel('参数 · 目标').fill('给出发布计划')
    await page.getByLabel('参数 · 交付物').fill('流程图')
    for (let i = 0; i < 3; i++) {
      await page.getByLabel('接收模型').nth(i).selectOption({ index: 1 })
      if (i) {
        await page.getByLabel('执行前确认').nth(i).uncheck()
        await page.getByLabel('结果需人工验收').nth(i).check()
      }
    }
    await button('创建任务并预览').click()
    await expect(modal).toContainText('确认后还会自动发送 1 个阶段')
    await expect(modal).toContainText('是否给出流程图和依据？')
    await button('确认发送并执行').click()
    await expect(modal).toContainText('待验收 · 1/3')
    await expect(modal).toContainText(first)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('是否给出流程图和依据？')
    await expect(button('退回修改')).toBeDisabled()
    await page.getByLabel('修改或驳回意见').fill('请补上图并标明负责人')
    await expect(button('验收通过')).toBeDisabled()
    await button('退回修改').click()
    await expect(modal).toContainText('待确认 · 1/3')
    await expect(modal.locator('details[open] pre').first()).toContainText('请补上图并标明负责人')
    expect(calls).toHaveLength(2)
    await button('确认发送并执行').click()
    await expect(modal.locator('.diagram-preview img')).toBeVisible()
    await modal.locator('.diagram-preview').click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.diagram-viewer')).toHaveCount(0)
    await expect(modal).toBeVisible()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toContain(first)
    expect(calls[2]).toContain('请补上图并标明负责人')
    await button('关闭任务中心').click()
    await expect(button('任务')).toHaveAccessibleDescription('1 项待处理')
    await page.reload()
    await button('任务').click()
    await button('待处理').click()
    await modal.getByLabel('搜索任务').fill('产品')
    await expect(modal.locator('.task-row')).toHaveCount(1)
    await modal.screenshot({ path: test.info().outputPath('task-center.png') })
    await modal.getByRole('button', { name: /产品发布.*待验收/ }).click()
    await page.setViewportSize({ width: 375, height: 760 })
    await expect(modal.locator('.diagram-preview img')).toBeVisible()
    await expect(modal).toContainText('45 Token')
    await modal.locator('.stage-review').screenshot({ path: test.info().outputPath('task-review.png') })
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('验收通过').click()
    await expect(button('验收通过并完成')).toBeVisible()
    expect(calls).toHaveLength(4)
    expect(calls[3]).toContain('第二版')
    expect(calls[3]).not.toMatch(/旧版本|补上图并标明负责人|已完成计划/)
    await expect(modal).toContainText('待验收 · 2/3')
    await button('验收通过并完成').click()
    await expect(modal).toContainText('已完成 · 3/3')
    await expect(modal).toContainText('60 Token')
    await expect(modal).toContainText('人工已通过')
    await button('返回任务列表').click()
    await expect(modal.getByLabel('搜索任务')).toHaveValue('产品')
    await expect(button('待处理')).toHaveAttribute('aria-pressed', 'true')
    await expect(modal.locator('.task-row')).toHaveCount(0)
    await button('已完成').click()
    await expect(modal.locator('.task-row')).toHaveCount(1)
    await button('关闭任务中心').click()
    await button('展开侧栏').click()
    await expect(button('任务')).toHaveAccessibleDescription('0 项待处理')
  } finally {
    await host.close()
  }
})

test('工作流 · 技能验收可以核对来源，驳回需确认且不会自动重复执行', async ({ page }) => {
  const host = await localHost(page)
  const call = (body?: unknown) =>
    host.request({ assistant: 'main', method: body ? 'POST' : 'GET', url: 'workflows', body })
  try {
    const draft = draftFixture({
      profile: {
        name: '验收模型',
        model: 'writer',
        format: 'openai',
        baseUrl: 'http://127.0.0.1:5103/v1',
        contextWindow: 8192,
        maxOutputTokens: 1024,
      },
    })
    await host.request({ assistant: 'main', method: 'POST', url: 'drafts', body: draft })
    const panel = await host.request({ assistant: 'main', method: 'GET', url: 'plugins' })
    if (!panel.plugins.find((p: { id: string }) => p.id === 'clock').enabled)
      await host.request({
        assistant: 'main',
        method: 'POST',
        url: 'plugins',
        body: { id: 'clock', enabled: true, revision: panel.revision },
      })
    const target = { binding: 'local:' + draft.next.binding, version: draft.next.version, label: '验收模型', rate: 1 }
    await call({
      action: 'start',
      template: {
        version: 1,
        name: '工具检查',
        stages: [
          {
            role: 'skill',
            skill: 'clock.city',
            prompt: '查询上海时间',
            confirm: true,
            needs: [],
            reviewRequired: true,
            acceptance: '是否给出了时区？',
          },
          { role: 'execute', skill: '', prompt: '汇总', confirm: false, needs: [0] },
        ],
      },
      targets: [target, target],
      values: {},
      minutes: 0,
      cost: 0,
      tokens: 0,
    })
    const calls: string[] = []
    let used = false
    await page.exposeFunction('modelFixture', (_: unknown, body: { tools: { function: { name: string } }[] }) => {
      const names = body.tools.map((t) => t.function.name)
      const intent = names.includes('aria_intent')
      const name = intent ? 'aria_intent' : used ? 'aria_finish' : names.find((n) => !n.startsWith('aria_'))!
      calls.push(name)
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
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('http://localhost/')
    await button('任务').click()
    await page.getByRole('button', { name: /工具检查.*待确认/ }).click()
    await button('确认发送并执行').click()
    const modal = page.getByRole('dialog', { name: '任务中心' })
    await expect(modal.getByText('是否给出了时区？', { exact: true })).toBeVisible({ timeout: 15000 })
    await expect(button('查看来源对话')).toBeVisible()
    await expect(button('退回修改')).toHaveCount(0)
    const before = [...calls]
    await page.getByLabel('修改或驳回意见').fill('缺少时区信息')
    await button('驳回并终止').click()
    await button('取消').click()
    await expect(modal).toContainText('待验收')
    await button('驳回并终止').click()
    await button('确认终止').click()
    await expect(modal).toContainText('已终止 · 0/2')
    await expect(modal).toContainText('缺少时区信息')
    await expect(button('查看来源对话')).toBeVisible()
    await expect(button('确认发送并执行')).toHaveCount(0)
    await button('返回任务列表').click()
    await button('已取消').click()
    await expect(modal.locator('.task-row')).toHaveCount(1)
    expect((await call()).runs[0]).toMatchObject({
      status: 'stopped',
      results: [],
      revisions: [{ conversation: expect.any(String), text: '时间已读取' }],
    })
    expect(calls).toEqual(before)
    await page.getByRole('button', { name: /工具检查.*已终止/ }).click()
    await button('回放结果').click()
    await expect(page.getByRole('dialog', { name: '阶段回放' })).toContainText('重新执行技能可能重复')
    await button('预览重跑任务').click()
    await expect(modal).toContainText('待确认 · 0/1')
    await expect(modal).toContainText('重跑技能可能重复')
    await expect(button('确认发送并执行')).toBeVisible()
    const fork = (await call()).runs[0]
    expect(fork.conversation).toBeUndefined()
    expect(fork.pendingReview).toBeUndefined()
    expect(fork.results).toEqual([])
    expect(calls).toEqual(before)
  } finally {
    await host.close()
  }
})

async function stageModels(host: Awaited<ReturnType<typeof localHost>>) {
  await host.request({
    assistant: 'main',
    method: 'POST',
    url: 'drafts',
    body: draftFixture({
      profile: {
        name: '阶段测试',
        model: 'planner',
        format: 'openai',
        baseUrl: 'http://127.0.0.1:5103/v1',
        contextWindow: 8192,
        maxOutputTokens: 1024,
      },
      models: [{ model: 'writer' }, { model: 'critic' }],
    }),
  })
}

test('工作流 · 空白动态阶段增删、调序和模板导入时引用、验收与单价跟随原阶段', async ({ page }) => {
  const host = await localHost(page)
  try {
    await stageModels(host)
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const row = (index: number) => page.getByRole('article', { name: '阶段 ' + index, exact: true })
    const modal = page.getByRole('dialog', { name: '任务中心' })
    await button('任务').click()
    await button('新建任务').click()
    await button('多步骤任务').click()
    await expect(page.getByLabel('阶段数量')).toHaveValue('1')
    await expect(button('删除阶段 1')).toBeDisabled()
    await expect(button('创建任务并预览')).toBeDisabled()
    await page.getByLabel('模板名称').fill('自由阶段')
    await page.getByLabel('阶段数量').selectOption('3')
    for (const [n, prompt] of ['拆分 {{目标}}', '初稿', '验收'].entries()) {
      await page.getByLabel('阶段 ' + (n + 1) + ' 指令').fill(prompt)
      await row(n + 1)
        .getByLabel('接收模型')
        .selectOption({ index: n + 1 })
      await row(n + 1)
        .getByLabel('每百万 Token 综合单价')
        .fill(String(n + 1))
    }
    await page.getByLabel('阶段 3 角色').selectOption('review')
    await page.getByLabel('阶段 3 验收要求').fill('核对 {{目标}}')
    await row(3).getByLabel('结果需人工验收').check()
    await page.getByLabel('参数 · 目标').fill('检查内容')
    await button('在阶段 1 后插入').click()
    await expect(page.getByLabel('阶段 2 指令')).toBeFocused()
    await page.getByLabel('阶段 2 指令').fill('收集资料')
    await row(2).getByLabel('接收模型').selectOption({ index: 2 })
    const ref = (i: number, n: number) => row(i).getByRole('checkbox', { name: '阶段 ' + n, exact: true })
    await expect(ref(3, 1)).toBeChecked()
    await expect(ref(3, 2)).not.toBeChecked()
    await expect(ref(4, 3)).toBeChecked()
    await button('下移阶段 2').click()
    await expect(page.getByLabel('阶段 3 指令')).toHaveValue('收集资料')
    await expect(page.getByLabel('阶段 2 指令')).toHaveValue('初稿')
    await expect(row(2).getByLabel('每百万 Token 综合单价')).toHaveValue('2')
    await expect(ref(4, 2)).toBeChecked()
    await expect(ref(4, 3)).not.toBeChecked()
    await button('上移阶段 2').click()
    const confirm = page.getByRole('dialog', { name: '确认调整阶段' })
    await expect(confirm).toContainText('阶段 2 对阶段 1 的引用')
    await page.keyboard.press('Escape')
    await expect(confirm).toHaveCount(0)
    await expect(ref(2, 1)).toBeChecked()
    await button('删除阶段 2').click()
    await expect(confirm).toContainText('阶段 4 对阶段 2 的引用')
    await button('取消').click()
    await expect(ref(4, 2)).toBeChecked()
    await button('删除阶段 2').click()
    await button('确认调整').click()
    await expect(page.getByLabel('阶段 3 角色')).toHaveValue('review')
    await expect(page.getByLabel('阶段 3 验收要求')).toHaveValue('核对 {{目标}}')
    await expect(row(3).getByLabel('结果需人工验收')).toBeChecked()
    await expect(row(3).getByLabel('每百万 Token 综合单价')).toHaveValue('3')
    await expect(row(3).locator('select option:checked').last()).toContainText('critic')
    await expect(ref(3, 2)).not.toBeChecked()
    await ref(3, 1).check()
    await page.getByLabel('阶段数量').selectOption('12')
    await expect(button('添加阶段')).toBeDisabled()
    await expect(button('在阶段 5 后插入')).toBeDisabled()
    await page.getByLabel('阶段数量').selectOption('3')
    await button('确认调整').click()
    await expect(page.getByLabel('参数 · 目标')).toHaveValue('检查内容')
    await expect(button('创建任务并预览')).toBeEnabled()
    await modal.evaluate((el) => (el.scrollTop = 0))
    await modal.screenshot({ path: test.info().outputPath('dynamic-desktop.png') })
    await page.setViewportSize({ width: 360, height: 760 })
    await modal.screenshot({ path: test.info().outputPath('dynamic-narrow.png') })
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('另存模板').click()
    await expect(modal).toContainText('模板已保存。')
    await button('返回新建任务').click()
    await page.getByText(/我的模板 · 1/).click()
    await button('导出 JSON').click()
    const raw = await page.getByLabel('模板 JSON').inputValue()
    expect(JSON.parse(raw).stages).toMatchObject([
      { needs: [] },
      { prompt: '收集资料', needs: [0] },
      { prompt: '验收', needs: [0], reviewRequired: true },
    ])
    expect(raw).not.toMatch(/检查内容|binding|rate|127.0.0.1|初稿/)
    await button('导入编辑').click()
    await expect(page.getByLabel('阶段数量')).toHaveValue('3')
    await expect(ref(3, 1)).toBeChecked()
    await expect(row(3).getByLabel('接收模型')).toHaveValue('')
  } finally {
    await host.close()
  }
})

test('工作流 · 执行中修改剩余阶段，逐版回放和单步重跑保留原记录', async ({ page }) => {
  const host = await localHost(page)
  const first = Promise.withResolvers<void>()
  const calls: string[] = []
  const answers = ['计划完成', '最初草稿', '修改版', '最终结果', '新分支结果']
  const state = () => host.request({ assistant: 'main', method: 'GET', url: 'workflows' })
  try {
    await stageModels(host)
    await page.exposeFunction('modelFixture', async (_: unknown, body: unknown) => {
      calls.push(JSON.stringify(body))
      if (calls.length === 1) await first.promise
      return {
        choices: [{ message: { content: answers[calls.length - 1] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 6, completion_tokens: 4 },
      }
    })
    await page.goto('http://localhost/')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const task = page.getByRole('dialog', { name: '任务中心' })
    await button('任务').click()
    await button('新建任务').click()
    await button('多步骤任务').click()
    await page.getByLabel('模板名称').fill('动手修改')
    await page.getByLabel('阶段 1 指令').fill('先整理 {{主题}}')
    await button('添加阶段').click()
    await page.getByLabel('阶段 2 指令').fill('旧指令 {{主题}}')
    await page.getByLabel('执行前确认').nth(1).uncheck()
    for (let i = 0; i < 2; i++)
      await page
        .getByLabel('接收模型')
        .nth(i)
        .selectOption({ index: i + 1 })
    await page.getByLabel('参数 · 主题').fill('发布')
    await button('创建任务并预览').click()
    await button('确认发送并执行').click()
    await expect.poll(() => calls.length).toBe(1)
    await button('调整未执行阶段').click()
    await expect(task).toContainText('已锁定')
    await expect(page.getByLabel('阶段 1 指令')).toHaveCount(0)
    await expect(button('上移阶段 2')).toBeDisabled()
    await expect(page.getByLabel('参数 · 主题')).toHaveValue('发布')
    await page.getByLabel('阶段 2 指令').fill('写 {{主题}} 草稿')
    await page.getByLabel('阶段 2 验收要求').fill('检查范围')
    await page.getByLabel('结果需人工验收').check()
    await button('添加阶段').click()
    await page.getByLabel('阶段 3 指令').fill('最终复核')
    await page.getByLabel('接收模型').nth(1).selectOption({ index: 3 })
    await button('保存阶段调整').click()
    await expect(task).toContainText('执行中 · 0/3')
    first.resolve()
    await expect(task).toContainText('已暂停 · 1/3')
    expect(calls).toHaveLength(1)
    await button('恢复调度').click()
    await expect(task).toContainText('待验收 · 1/3')
    expect(calls[1]).toContain('写 发布 草稿')
    expect(calls[1]).toContain('计划完成')
    expect(calls.join('')).not.toContain('旧指令')
    await page.getByLabel('修改或驳回意见').fill('需列出风险')
    await button('退回修改').click()
    await button('确认发送并执行').click()
    await expect(task).toContainText('待验收 · 1/3')
    await button('验收通过').click()
    await expect(task).toContainText('待确认 · 2/3')
    await button('确认发送并执行').click()
    await expect(task).toContainText('已完成 · 3/3')
    expect(calls).toHaveLength(4)
    expect(calls[3]).toContain('修改版')
    expect(calls[3]).not.toContain('最初草稿')
    const original = (await state()).runs[0]
    await page.reload()
    await button('任务').click()
    await page.getByRole('button', { name: /动手修改.*已完成/ }).click()
    await button('回放结果').click()
    const history = page.getByRole('dialog', { name: '阶段回放' })
    await expect(history).toContainText('最终结果')
    await button('上一条').click()
    await expect(history.locator('pre').first()).toContainText('最初草稿')
    await expect(history.locator('pre').first()).toContainText('需列出风险')
    await expect(history.locator('pre').last()).toContainText('修改版')
    await button('上一条').click()
    await expect(history.locator('pre').first()).not.toContainText('需列出风险')
    await expect(history.locator('pre').last()).toContainText('最初草稿')
    await expect(history).toContainText('修改或驳回意见')
    await page.getByLabel('回放版本').selectOption('0')
    await expect(history.locator('pre').last()).toContainText('计划完成')
    await expect(button('上一条')).toBeDisabled()
    await page.getByLabel('回放版本').selectOption('2')
    await history.screenshot({ path: test.info().outputPath('playback.png') })
    await page.setViewportSize({ width: 360, height: 760 })
    await history.screenshot({ path: test.info().outputPath('playback-narrow.png') })
    expect(await history.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await button('关闭回放').click()
    await expect(task).toContainText('已完成 · 3/3')
    expect((await state()).runs).toHaveLength(1)
    await button('回放结果').click()
    await button('上一条').click()
    await button('预览重跑任务').click()
    await expect(task).toContainText('待确认 · 1/2')
    await expect(task).toContainText('重放自阶段 2 · 第 2 版')
    await expect(task).toContainText('需列出风险')
    expect(calls).toHaveLength(4)
    await button('确认发送并执行').click()
    await expect(task).toContainText('待验收 · 1/2')
    expect(calls[4]).toEqual(calls[2])
    await button('验收通过并完成').click()
    await expect(task).toContainText('已完成 · 2/2')
    const after = (await state()).runs
    expect(after).toHaveLength(2)
    expect(after[1]).toEqual(original)
    expect(after[0].results[1].text).toBe('新分支结果')
    expect(calls).toHaveLength(5)
    await button('查看原任务').click()
    await expect(task).toContainText('已完成 · 3/3')
    await button('追加阶段').click()
    await expect(page.getByLabel('阶段 4 指令')).toHaveValue('')
    await expect(page.getByLabel('阶段 3 指令')).toHaveCount(0)
    await button('返回任务详情').click()
    await expect(task).toContainText('已完成 · 3/3')
  } finally {
    first.resolve()
    await host.close()
  }
})

test('工作流 · 回放后选择继续，原模型失效先暂停，更新后只执行新计划', async ({ page }) => {
  const host = await localHost(page)
  const calls: string[] = []
  const post = (body: object) => host.request({ assistant: 'main', method: 'POST', url: 'workflows', body })
  try {
    await stageModels(host)
    const model = { binding: 'local:gone', version: 'version', label: '旧模型', rate: 0 }
    const stage = { role: 'execute', confirm: true, needs: [], prompt: '起草', skill: '' }
    const source = (
      await post({
        action: 'start',
        template: {
          version: 1,
          name: '历史计划',
          stages: [stage, { ...stage, prompt: '检查', confirm: false, needs: [0] }],
        },
        values: {},
        targets: [model, model],
        minutes: 0,
        tokens: 0,
        cost: 0,
      })
    ).runs[0]
    for (const [index, text] of ['旧草稿', '旧结论'].entries()) {
      if (!index) await post({ action: 'approve', id: source.id, index })
      await post({ action: 'claim', id: source.id, index })
      await post({ action: 'finish', id: source.id, index, tokens: 5, text })
    }
    await page.exposeFunction('modelFixture', (_: unknown, body: unknown) => {
      calls.push(JSON.stringify(body))
      return {
        choices: [{ message: { content: calls.length === 1 ? '新草稿' : '新结论' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      }
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto('http://localhost/')
    await button('任务').click()
    await page.getByRole('button', { name: /历史计划.*已完成/ }).click()
    await button('回放结果').click()
    await button('上一条').click()
    await page.getByLabel(/继续执行后续/).check()
    await button('预览重跑任务').click()
    await expect(page.getByText('待确认 · 0/2')).toBeVisible()
    await button('确认发送并执行').click()
    await expect(page.getByText(/原模型已变化/)).toBeVisible()
    expect(calls).toHaveLength(0)
    await button('调整未执行阶段').click()
    for (let n = 0; n < 2; n++)
      await page
        .getByLabel('接收模型')
        .nth(n)
        .selectOption({ index: n + 1 })
    await page.getByLabel('阶段 1 指令').fill('改写')
    await button('保存阶段调整').click()
    await expect(page.getByText('确认后还会自动发送 1 个阶段')).toBeVisible()
    await button('确认发送并执行').click()
    await expect(page.getByText('已完成 · 2/2')).toBeVisible()
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('改写')
    expect(calls[1]).toContain('新草稿')
    expect(calls.join('')).not.toMatch(/旧草稿|旧结论/)
  } finally {
    await host.close()
  }
})
