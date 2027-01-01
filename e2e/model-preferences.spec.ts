import { randomUUID } from 'node:crypto'
import { localHost } from './local-host.js'
import { test, expect } from '@playwright/test'
import { identifyEndpoint, describeProtocol } from '../packages/ui/src/provider-protocol.js'
import { modelStore, rankModels, switchAllowed } from '../packages/ui/src/model-preferences.js'

const scope = { assistant: 'main', host: 'mac', user: 'owner', workspace: '' }
const memory = (values: Record<string, string> = {}) => ({
  getItem(key: string) {
    return values[key] ?? null
  },
  setItem(key: string, value: string) {
    values[key] = value
  },
  removeItem(key: string) {
    delete values[key]
  },
})
test('新装使用助手默认直连，迁移尊重明确选择的 Codex 配置且不重复覆盖', () => {
  expect(modelStore(scope, memory()).read()).toBeNull()
  const storage = memory({ 'aria.chat.source.main': 'aria', 'aria.new-chat-model.mac.main': 'local:old' })
  const store = modelStore(scope, storage)
  expect(store.read()).toEqual({ providerId: 'codex:aria', model: '' })
  store.save(null)
  expect(modelStore(scope, storage).read()).toBeNull()
  expect(storage.getItem('aria.chat.source.main')).toBeNull()
  expect(storage.getItem('aria.new-chat-model.mac.main')).toBeNull()
})
test('保留旧直连绑定，存储失败可恢复且不会静默回退', () => {
  const key = 'aria.new-chat-model.mac.main'
  const storage = memory({ [key]: 'local:abc' })
  expect(
    modelStore(scope, {
      ...storage,
      setItem: () => {
        throw Error()
      },
    }).read(),
  ).toMatchObject({ binding: 'local:abc' })
  expect(storage.getItem(key)).toBe('local:abc')
  expect(modelStore(scope, storage).read()).toMatchObject({ binding: 'local:abc' })
  expect(
    modelStore(scope, {
      ...storage,
      getItem: () => {
        throw Error()
      },
    }).read(),
  ).toMatchObject({ providerId: 'unavailable' })
  expect(modelStore(scope, memory({ [key]: 'malformed' })).read()).toMatchObject({ providerId: 'unavailable' })
})
test('默认与偏好按用户、工作区和助手独立，远端不能继承本机绑定', () => {
  const storage = memory({ 'aria.new-chat-model.mac.main': 'local:abc' })
  const remote = { ...scope, workspace: 'remote:a', user: 'alice' }
  const store = modelStore(remote, storage)
  expect(store.read()).toBeNull()
  const choice = { providerId: 'server:e', model: 'a', binding: '["e","v1"]' }
  store.save(choice)
  store.recent(choice)
  expect(store.prefs().recent).toEqual([{ providerId: 'server:e', model: 'a' }])
  for (const next of [
    { ...remote, user: 'bob' },
    { ...remote, workspace: 'remote:b' },
    { ...remote, assistant: 'life' },
  ]) {
    expect(modelStore(next, storage).read()).toBeNull()
    expect(modelStore(next, storage).prefs().recent).toEqual([])
  }
  expect(modelStore(scope, storage).read()).toMatchObject({ binding: 'local:abc' })
})
test('不同提供方同名模型可独立收藏隐藏，搜索恢复隐藏项，去重并按组排序', () => {
  const models = ['a', 'b', 'c', 'd', 'e'].map((model) => ({ providerId: 'server:one', providerName: '服务端', model }))
  const other = { providerId: 'codex:local', providerName: 'Codex', model: 'a' }
  const prefs = {
    favorites: [other],
    recent: [other, models[3]!],
    hidden: { 'server:one': ['a'] },
    order: { 'server:one': ['e', 'c'] },
  }
  const all = [...models, other, other]
  expect(rankModels(all, prefs, '', false).map((row) => row.model)).toEqual(['a', 'd', 'e', 'c', 'b'])
  expect(rankModels(all, prefs, '服务', false)).toContainEqual(models[0])
  expect(rankModels(all, prefs, 'CODEX', false)).toEqual([other])
  expect(rankModels(all, prefs, '', true)).toHaveLength(6)
})
test('已停用网关不能被选中，绑定后仍限制跨引擎和配置切换', () => {
  const a = { providerId: 'codex:local', model: 'same' }
  const b = { providerId: 'gateway:local:id', model: 'same', binding: 'id' }
  const direct = { providerId: 'server:e', model: 'same' }
  expect(switchAllowed(direct, a, false)).toBeTruthy()
  expect(switchAllowed(direct, b, false)).toBeFalsy()
  for (const next of [b, direct, { ...a, providerId: 'codex:aria' }]) expect(switchAllowed(a, next, true)).toBeFalsy()
  expect(switchAllowed(b, a, true)).toBeFalsy()
  expect(switchAllowed(b, { ...b, effort: 'high' }, true)).toBeFalsy()
  expect(switchAllowed(a, { ...a, model: 'another' }, true)).toBeTruthy()
})

test('协议识别只匹配明确的接口路径、服务根地址和 CLI 声明', () => {
  for (const [suffix, format] of [
    ['messages', 'anthropic'],
    ['chat/completions', 'openai'],
    ['responses', 'openai-responses'],
  ]) {
    expect(identifyEndpoint('https://proxy.test/team/v2/' + suffix + '/')).toEqual({
      root: 'https://proxy.test/team/v2',
      endpoint: format,
      service: undefined,
    })
  }
  expect(identifyEndpoint('https://api.openai.com/v1/')?.service?.formats).toEqual(['openai', 'openai-responses'])
  expect(identifyEndpoint('https://api.anthropic.com/v1')?.service?.formats).toEqual(['anthropic'])
  expect(identifyEndpoint('https://api.openai.com.example.org/v1')?.service).toBeUndefined()
  expect(identifyEndpoint('https://responses')?.endpoint).toBeUndefined()
  expect(identifyEndpoint('https://example.org/v1?token=test')).toBeUndefined()
  expect(identifyEndpoint('https://name:pass@example.org/v1')).toBeUndefined()
  const provider: import('../packages/contracts/index.js').ProviderDescriptor = {
    id: 'codex:local',
    engine: 'codex',
    format: 'codex',
    name: 'local',
    models: [],
    capabilities: { switchModelInSession: true, handoff: false },
  }
  expect(describeProtocol(provider, { provider: 'third-party' }).name).toBe('Codex App Server')
  expect(describeProtocol(provider, { provider: 'third-party', wireApi: 'openai' }).name).toBe('Chat Completions')
  expect(describeProtocol({ ...provider, baseUrl: 'https://example.org/v1', format: 'openai' }).name).toBe(
    'Codex App Server',
  )
  expect(describeProtocol({ ...provider, engine: 'direct', format: 'anthropic' }).name).toBe('Messages')
})

test('Mac 上 CLI 不接管新对话，网关同名项绑定失效时阻止发送，保留草稿', async ({ page }) => {
  const { join } = await import('node:path')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { randomBytes } = await import('node:crypto')
  const modulePath = '../apps/desktop/dist/host.js'
  const { openHost } = await import(modulePath)
  const dir = await mkdtemp(join(tmpdir(), 'aria-models-'))
  const host = await openHost(dir, 'plugins', '2'.repeat(64), randomBytes(32))
  const calls: string[] = []
  const gatewayId = 'original'
  try {
    await page.exposeFunction(
      'invokeLocal',
      async (_: string, { payload }: { payload: import('../packages/contracts/index.js').WorkspaceRequest }) => {
        if (!payload) return { error: 'INVALID_MESSAGE' }
        calls.push(payload.url)
        if (payload.url === 'agent/list') return { data: { available: true, items: [] } }
        if (payload.url === 'agent/defaults')
          return { data: { model: 'same', effortPreset: 'high', effectiveEffort: 'high' } }
        if (payload.url === 'agent/models')
          return {
            data: {
              provider: 'custom-cli',
              wireApi: 'openai-responses',
              defaultModel: 'same',
              defaultEffort: 'high',
              models: [{ id: 'same', label: 'same', efforts: ['low', 'high'], defaultEffort: 'high' }],
              gateways: [
                {
                  id: gatewayId,
                  name: '网关',
                  model: 'same',
                  baseUrl: 'https://example.org/v1',
                  format: 'openai',
                  effort: '',
                },
                {
                  id: 'other',
                  name: '网关',
                  model: 'other',
                  baseUrl: 'https://example.org/v1',
                  format: 'openai',
                  effort: '',
                },
              ],
            },
          }
        try {
          return { data: (await host.request(payload)) ?? null }
        } catch (e) {
          return { error: (e as Error).message }
        }
      },
    )
    await page.addInitScript(() => {
      Object.assign(window, {
        __ARIA_LOCAL_CORE__: true,
        __TAURI__: { core: { invoke: Reflect.get(window, 'invokeLocal') } },
      })
    })
    await page.route('http://localhost/**', (route) => {
      const path = new URL(route.request().url()).pathname
      return route.fulfill({
        path: join('apps/desktop/frontend/dist', path === '/' ? 'index.html' : path.replace(/^\/assistant\//, '')),
      })
    })
    await page.goto('http://localhost/')
    const picker = page.getByRole('button', { name: '选择会话模型' })
    await expect(picker).toContainText('选择模型')
    await page.locator('.composer textarea').fill('保留草稿')
    await picker.click()
    const sources = page.getByRole('navigation', { name: '筛选提供方' })
    const search = page.getByLabel('搜索模型')
    const list = page.locator('.picker-list')
    const models = list.locator('[data-model]')
    const aria = list.locator('[data-provider="codex:aria"] [data-model="same"]')
    await expect(aria).toBeVisible()
    await aria.click()
    await page.setViewportSize({ width: 320, height: 320 })
    await expect(aria).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ width: 1200, height: 840 })
    await search.fill('custom-cli')
    await expect(models).toHaveCount(4)
    await sources.getByRole('button', { name: 'Codex · Aria 配置 · Responses' }).click()
    await expect(models).toHaveCount(2)
    await search.press('Control+2')
    await expect(aria).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.protocol-info')).toContainText('custom-cli')
    await expect(page.locator('.effort-grid input')).toHaveCount(3)
    await aria.locator('..').getByRole('button', { name: '收藏', exact: true }).click()
    await sources.getByRole('button', { name: '我的收藏' }).click()
    await expect(models).toHaveCount(1)
    await expect(aria).toHaveAttribute('aria-pressed', 'true')
    await search.fill('not-found')
    await expect(page.locator('.apply-model')).toHaveCount(0)
    await search.fill('/responses')
    await expect(models).toHaveCount(1)
    await aria.dblclick({ delay: 50 })
    await expect(page.locator('.provider-picker')).toHaveCount(0)
    await expect(page.locator('.agent-room .note')).toContainText('Codex · Aria 配置')
    await expect(page.locator('.composer textarea')).toHaveValue('保留草稿')
    await picker.click()
    await expect(list.locator('[data-provider^="gateway:"]')).toHaveCount(0)
    await sources.getByRole('button', { name: 'Codex · 系统配置 · Responses' }).click()
    await expect(models).toHaveCount(2)
    const row = list.locator('[data-provider="codex:local"]:has([data-model="same"])')
    await row.locator('[data-model]').click()
    await page.setViewportSize({ width: 320, height: 520 })
    await expect(page.locator('.picker-actions')).toBeInViewport({ ratio: 1 })
    await expect(sources.locator('[aria-pressed=true]')).toBeInViewport()
    expect(
      await page
        .locator('.provider-picker,.picker-heading,.picker-list,.effort-grid,.picker-actions')
        .evaluateAll((elements) => elements.every((el) => el.scrollWidth <= el.clientWidth)),
    ).toBeTruthy()
    await page.setViewportSize({ width: 1200, height: 840 })
    await row.locator('.set-default').click()
    await expect(page.locator('.agent-room .note')).toContainText('Codex · Aria 配置')
    await page.reload()
    await expect(page.locator('.agent-room .note')).toContainText('Codex · 系统配置')
    await picker.click()
    await sources.getByRole('button', { name: 'Codex · 系统配置 · Responses' }).click()
    await page.setViewportSize({ width: 600, height: 320 })
    await expect(page.locator('.picker-preference')).toBeVisible()
    await expect(page.locator('.picker-actions')).toBeInViewport({ ratio: 1 })
    await expect.poll(() => list.evaluate((element) => element.clientHeight)).toBeGreaterThan(70)
    const browserHeight = await page.locator('.model-browser').evaluate((el) => el.clientHeight)
    expect(await page.locator('.model-info').evaluate((el) => el.clientHeight)).toBe(browserHeight)
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1200, height: 840 })
    await page.evaluate(() => {
      const key = 'aria.model-choice.' + JSON.stringify(['mac', 'owner', '', 'main'])
      localStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          choice: { providerId: 'gateway:local:original', binding: 'original', model: 'same' },
        }),
      )
    })
    for (const url of ['http://localhost/', 'http://localhost/?agent=new']) {
      await page.goto(url)
      await expect(page.getByText(/原 Codex 网关已停用/).first()).toBeVisible()
      await picker.click()
      await page.getByRole('button', { name: '显示隐藏' }).click()
      await search.fill('网关')
      await expect(list.locator('[data-provider^="gateway:"]')).toHaveCount(0)
      await page.keyboard.press('Escape')
    }
    const composer = page.locator('.composer textarea')
    await composer.fill('核对后再发送')
    await composer.press('Enter')
    await expect(composer).toHaveValue('核对后再发送')
    expect(calls.filter((c) => ['agent/create', 'agent/send', 'agent/configure'].includes(c))).toEqual([])
    await picker.click()
    await page.getByRole('button', { name: '清除默认模型' }).click()
    await expect(picker).toContainText('选择模型')
    await expect(composer).toHaveValue('核对后再发送')
  } finally {
    await page.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('已绑定且没有历史时仍可设置原生模型的默认推理强度，不改动当前会话', async ({ page }) => {
  const id = randomUUID()
  const model = 'gpt-6.3-astra'
  const host = await localHost(page, ({ url }, forward) => {
    if (url === 'agent/list') return { available: true, items: [] }
    if (url === 'agent/models')
      return {
        provider: 'test',
        wireApi: 'openai-responses',
        models: [{ id: model, label: model, efforts: ['low', 'high'], defaultEffort: 'low' }],
        defaultModel: model,
        defaultEffort: 'low',
      }
    if (url === 'conversations') return [{ conversationId: id, title: '已授权目录' }]
    if (url === 'conversations/' + id) return { messages: [], events: [], task: null, lastEventSeq: 0 }
    if (url === 'conversations/' + id + '/requests') return []
    if (url === 'conversations/' + id + '/poll')
      return new Promise((resolve) => setTimeout(() => resolve({ page: [], notices: [], mark: '1' }), 250))
    return forward()
  })
  try {
    await page.goto('http://localhost/?chat=' + id)
    const picker = page.getByRole('button', { name: '选择会话模型' })
    const field = page.locator('.composer textarea')
    await field.fill('保留当前草稿')
    const open = async () => {
      await picker.click()
      await page.getByRole('button', { name: 'Codex · 系统配置 · Responses', exact: true }).click()
      await page.getByLabel('搜索模型').fill('as')
      await page.locator('[data-provider="codex:local"] [data-model="gpt-6.3-astra"]').click()
    }
    await open()
    await expect(page.locator('.picker-notices')).toContainText('已绑定')
    await expect(page.locator('.effort-options legend')).toHaveText('新对话默认推理强度')
    const high = page.locator('.effort-grid input[value=high]')
    await expect(high).toBeVisible()
    await high.check()
    await page.locator('[data-provider="codex:local"] [data-model="gpt-6.3-astra"]').dblclick()
    await expect(page.locator('.picker-preference')).toHaveCount(0)
    await page.getByRole('button', { name: '设为新对话默认', exact: true }).click()
    await expect(field).toHaveValue('保留当前草稿')
    await expect(page).toHaveURL('http://localhost/?chat=' + id)
    await open()
    await expect(high).toBeChecked()
    await expect(page.locator('.picker-preference')).toContainText('high')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(picker).toContainText(model + ' · high')
    await picker.click()
    await expect(page.locator('.effort-options legend')).toHaveText('推理强度')
    await expect(high).toBeChecked()
    await expect(page.getByRole('button', { name: '设为新对话默认', exact: true })).toHaveCount(0)
    expect(host.calls.filter(({ url }) => /agent\/(create|configure|send)|handoff\/|\/model$/.test(url))).toEqual([])
  } finally {
    await host.close()
  }
})

test('损坏的提供方标识不能把带接收方绑定的默认值解释为跟随助手', () => {
  const storage = memory()
  const store = modelStore(scope, storage)
  store.save({ providerId: 'assistant', model: '', binding: 'local:old' })
  expect(store.read()).toEqual({ providerId: 'unavailable', model: '' })
  store.save({ providerId: 'server:one', model: 'same', binding: '["other","route"]' })
  expect(store.read()).toEqual({ providerId: 'unavailable', model: '' })
})

test('直连步数上限按客户端、账号、工作区和助手隔离，自动模式清除偏好', () => {
  const storage = memory()
  const store = modelStore(scope, storage)
  expect(store.stepLimit()).toBeUndefined()
  store.saveStepLimit(13)
  expect(modelStore(scope, storage).stepLimit()).toBe(13)
  for (const other of [{ host: 'web' }, { user: 'bob' }, { assistant: 'life' }, { workspace: 'a' }])
    expect(modelStore({ ...scope, ...other }, storage).stepLimit()).toBeUndefined()
  store.saveStepLimit(undefined)
  expect(store.stepLimit()).toBeUndefined()
  expect(modelStore(scope, { ...storage, getItem: () => '999' }).stepLimit()).toBeUndefined()
})

test('CLI 缺失、兼容、较早、未知都不干扰直连，移除后保留已选偏好', async ({ page }) => {
  let available = false,
    warning = ''
  const host = await localHost(page, ({ url }) =>
    url === 'agent/list' ? { available, items: [], compatibility: { warning } } : undefined,
  )
  try {
    const picker = page.getByRole('button', { name: '选择会话模型' })
    for (const [enabled, message] of [
      [false, ''],
      [true, ''],
      [true, 'Codex CLI 0.80.0 尚未验证'],
      [true, 'Codex CLI 尚未验证'],
    ] as const) {
      available = enabled
      warning = message
      const before = host.calls.filter((c) => c.url === 'agent/list').length
      await page.goto('http://localhost/')
      await expect.poll(() => host.calls.filter((c) => c.url === 'agent/list').length).toBeGreaterThan(before)
      await expect(picker).toContainText('选择模型')
      await expect(page.locator('.codex-compatibility')).toHaveCount(0)
      await expect(page.locator('.composer textarea')).toBeEditable()
      expect(
        host.calls
          .slice()
          .reverse()
          .find((c) => c.url.startsWith('agent/'))?.url,
      ).toBe('agent/list')
      if (message) {
        await picker.click()
        await expect(page.locator('.picker-notices')).toContainText(message)
        await page.keyboard.press('Escape')
      }
    }
    expect(
      host.calls.filter((c) => c.url.startsWith('agent/') && !['agent/list', 'agent/models'].includes(c.url)),
    ).toEqual([])
    available = false
    warning = '未找到本机 Codex CLI'
    await page.evaluate(() => localStorage.setItem('aria.chat.source.main', 'aria'))
    await page.reload()
    await expect(picker).toContainText('默认模型不可用')
    await expect(page.getByText(warning)).toBeVisible()
    const draft = page.locator('.composer textarea')
    await draft.fill('请勿改投')
    await draft.press('Enter')
    await expect(draft).toHaveValue('请勿改投')
    expect(host.calls.some((c) => /messages$|agent\/(create|send|login)/.test(c.url))).toBe(false)
    available = true
    warning = 'Codex CLI 0.180.0 尚未验证，可继续使用。如遇兼容问题，请检查 CLI 是否支持 App Server。'
    await page.reload()
    await expect(page.locator('.agent-room .note')).toContainText('Codex · Aria 配置')
    await expect(page.getByText(warning)).toHaveCount(0)
    await expect(page.locator('.agent-room textarea')).toBeEditable()
    await picker.click()
    await expect(page.locator('.picker-notices')).toBeAttached()
    await expect(page.getByText(warning)).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('Codex 版本提示只在选用前出现，选用后和历史对话中不再提示', async ({ page }) => {
  const warning = 'Codex CLI 0.180.0 尚未验证，可继续使用。如遇兼容问题，请检查 CLI 是否支持 App Server。'
  const agent = {
    id: randomUUID(),
    title: '版本提示测试',
    path: '',
    updated: 1,
    status: 'idle',
    waiting: false,
    approvals: [],
    runId: '',
    revision: 1,
    profile: 'local',
    entries: [{ id: 'user', kind: 'user', title: '', text: '之前的消息' }],
    model: 'mock',
    settings: { model: 'mock', disabled: [] },
  }
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [agent], compatibility: { warning } }
    if (url === 'agent/models') return { provider: 'mock', models: [] }
    if (url === 'agent/poll') return agent
  })
  try {
    const picker = page.getByRole('button', { name: '选择会话模型' })
    await page.goto('http://localhost/')
    await picker.click()
    await page.locator('[data-provider="codex:local"] button[data-model=""]').click()
    await expect(page.locator('.picker-notices')).toContainText(warning)
    await page.locator('.apply-model').click()
    await expect(page.locator('.agent-room .note')).toContainText('Codex · 系统配置')
    await expect(page.getByText(warning)).toHaveCount(0)
    await page.goto('http://localhost/?agent=' + agent.id)
    await expect(page.locator('.agent-room .user')).toContainText('之前的消息')
    await expect(page.getByText(warning)).toHaveCount(0)
    await picker.click()
    await expect(page.locator('[data-provider="codex:local"] button[data-model=""]')).toBeVisible()
    await expect(page.getByText(warning)).toHaveCount(0)
  } finally {
    await host.close()
  }
})

test('本机管理的账号与模型共用分类，来回切换保留表单，原生入口与历史导航一致', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.addInitScript(() => Object.assign(window, { __ARIA_DESKTOP__: true, __ARIA_MANAGEMENT__: true }))
    await page.setViewportSize({ width: 450, height: 520 })
    await page.goto('http://localhost/?assistant=life')
    const field = page.getByLabel('发送消息')
    await field.fill('保留在生活助手的草稿')
    const entry = page.url()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('连接模型').click()
    const category = page.getByRole('combobox', { name: '设置分类', exact: true })
    await expect(category).toHaveValue('models')
    await page.evaluate(() => window.dispatchEvent(new Event('aria-open-models')))
    const tabs = page.getByRole('navigation', { name: '模型设置分类' })
    const active = tabs.locator('[aria-current]')
    const header = page.getByRole('navigation', { name: '本机管理' })
    await expect(active).toHaveText('本机直连')
    await page.goBack()
    await expect(category).toHaveValue('models')
    await expect(header).toHaveCount(0)
    await page.goForward()
    await expect(active).toHaveText('本机直连')
    const top = await tabs.boundingBox()
    await tabs.getByText('账号与服务器').click()
    await expect(page.getByLabel('服务器网址')).toBeVisible()
    await expect(header.locator('[aria-current]')).toHaveText('提供方管理')
    await expect(active).toHaveText('账号与服务器')
    await expect(page).toHaveURL(/assistant=life&page=models&tab=workspace/)
    await expect(page.locator('.space-side')).toHaveCount(0)
    expect(await tabs.boundingBox()).toEqual(top)
    await page.getByLabel('服务器网址').fill('https://example.invalid')
    await page.getByLabel('用户名').fill('test')
    await page.getByLabel('密码', { exact: true }).fill('fixture')
    await tabs.getByText('本机直连').click()
    await expect(active).toHaveText('本机直连')
    await page.goBack()
    await expect(active).toHaveText('账号与服务器')
    await expect(page.getByLabel('用户名')).toHaveValue('test')
    await expect(page.getByLabel('密码', { exact: true })).toHaveValue('')
    await page.goForward()
    await button('新增模型').click()
    await page.getByLabel('提供方名称').fill('未保存模型')
    await tabs.getByText('账号与服务器').click()
    await expect(page.getByLabel('服务器网址')).toHaveValue('https://example.invalid')
    await tabs.getByText('本机直连').click()
    await expect(page.getByLabel('提供方名称')).toHaveValue('未保存模型')
    await page.keyboard.press('Escape')
    await expect(button('新增模型')).toBeVisible()
    await button('返回对话').click()
    await expect(page).toHaveURL(entry)
    await expect(field).toHaveValue('保留在生活助手的草稿')
    await page.evaluate(() => window.dispatchEvent(new Event('aria-open-workspace')))
    await expect(active).toHaveText('账号与服务器')
    await page.evaluate(() => window.dispatchEvent(new Event('aria-open-models')))
    await expect(active).toHaveText('本机直连')
    await page.evaluate(() => window.dispatchEvent(new Event('aria-return-chat')))
    await expect(page).toHaveURL(entry)
    await expect(field).toHaveValue('保留在生活助手的草稿')
    await expect(page.getByRole('button', { name: '登录服务器', exact: true })).toHaveCount(0)
    await button('展开侧栏').click()
    await page.locator('.settings-shortcuts').click()
    await page.locator('.workspace-link').click()
    await expect(category).toHaveValue('workspace')
    await expect(header).toHaveCount(0)
    await page.reload()
    await expect(category).toHaveValue('workspace')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('账号与服务器')
    await expect(page.getByLabel('用户名')).toHaveValue('')
    expect(host.calls.filter((c) => c.url === 'workspace' && c.method === 'POST')).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('管理页内设置默认模型只更改偏好，取消和保存都留在原页', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [] }
    if (url === 'agent/models')
      return {
        provider: 'mock',
        defaultModel: 'mock',
        defaultEffort: 'high',
        models: [{ id: 'mock', label: 'mock', efforts: ['low', 'high'], defaultEffort: 'high' }],
      }
  })
  try {
    await page.goto('http://localhost/')
    const field = page.getByLabel('发送消息')
    await field.fill('测试草稿')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('连接模型').click()
    const defaults = button('设置新对话默认模型')
    await defaults.click()
    const dialog = page.getByRole('dialog', { name: '设置新对话默认模型' })
    await expect(dialog).toBeVisible()
    await expect(page).toHaveURL(/page=models/)
    await page.keyboard.press('Escape')
    await expect(defaults).toBeFocused()
    await defaults.click()
    const row = dialog.locator('[data-provider="codex:local"] [data-model="mock"]')
    await row.click()
    await dialog.locator('.effort-grid input[value=low]').check()
    await expect(dialog.getByText('新对话默认推理强度')).toBeVisible()
    await row.dblclick()
    await expect(defaults).toContainText('mock')
    await expect(page).toHaveURL(/page=models/)
    await defaults.click()
    await expect(dialog.locator('.effort-grid input[value=low]')).toBeChecked()
    await button('清除默认模型').click()
    await expect(defaults).toBeVisible()
    await button('返回对话').click()
    await expect(field).toHaveValue('测试草稿')
    expect(
      host.calls.filter((c) => ['agent/create', 'agent/send', 'agent/configure', 'handoff/start'].includes(c.url)),
    ).toEqual([])
  } finally {
    await host.close()
  }
})

test('从 Codex 选择器打开原生账号页会收起浮层，回到对话保留草稿', async ({ page }) => {
  const host = await localHost(page, ({ url }) => {
    if (url === 'agent/list') return { available: true, items: [] }
    if (url === 'agent/models') return { provider: 'mock', models: [] }
  })
  try {
    await page.addInitScript(() => {
      Object.assign(window, { __ARIA_DESKTOP__: true, __ARIA_MANAGEMENT__: true })
      localStorage.setItem('aria.chat.source.main', 'aria')
    })
    await page.goto('http://localhost/')
    const draft = page.locator('.agent-room textarea')
    await draft.fill('未发送的 Codex 草稿')
    await page.getByRole('button', { name: '选择会话模型' }).click()
    await expect(page.locator('.provider-picker')).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new Event('aria-open-workspace')))
    await expect(page.locator('.model-tabs [aria-current]')).toHaveText('账号与服务器')
    await expect(page.locator('.provider-picker')).toHaveCount(0)
    await page.getByRole('button', { name: '返回对话' }).click()
    await expect(draft).toHaveValue('未发送的 Codex 草稿')
    expect(host.calls.some((call) => /agent\/(login|send|create)/.test(call.url))).toBe(false)
  } finally {
    await host.close()
  }
})

test('旧 App Server 草稿仅可删除或另建直连，原密钥与绑定不自动迁移', async ({ page }) => {
  const profile = {
    name: '旧配置',
    model: 'sample',
    format: 'codex',
    apiKey: 'do-not-copy',
    baseUrl: 'https://example.invalid/v1',
    contextWindow: 8192,
    maxOutputTokens: 1024,
    proxy: '',
  }
  const localId = randomUUID()
  const version = randomUUID()
  const host = await localHost(page, ({ url, method }) => {
    if (url === 'drafts' && method === 'GET') return [{ profile, localId, version }]
    if (url === 'drafts' && method === 'POST') return { ok: true }
  })
  try {
    await page.goto('http://localhost/?page=models')
    await expect(page.locator('.local-draft')).toContainText('已停用')
    await expect(page.locator('.local-draft .use-model')).toHaveCount(0)
    await page.getByRole('button', { name: '另建直连 旧配置' }).click()
    await expect(page.getByLabel('接口格式')).toHaveValue('openai-responses')
    await expect(page.locator('option[value="codex"]')).toHaveCount(0)
    await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('')
    await expect(page.getByLabel('API 根地址')).toHaveValue(profile.baseUrl)
    await page.getByRole('button', { name: '保存到本地', exact: true }).click()
    const writes = host.calls.filter((c) => c.url === 'drafts' && c.method === 'POST')
    expect(writes).toHaveLength(1)
    expect(writes[0]?.body).toMatchObject({
      next: { profile: { format: 'openai-responses', model: 'sample', apiKey: '' } },
    })
    expect(JSON.stringify(writes)).not.toContain('do-not-copy')
    expect(JSON.stringify(writes)).not.toContain(localId)
    expect(JSON.stringify(writes)).not.toContain(version)
  } finally {
    await host.close()
  }
})

test('窄窗首次连接保留草稿，场景与模板只在确认后改写输入', async ({ page }) => {
  const host = await localHost(page)
  try {
    await page.setViewportSize({ width: 450, height: 520 })
    await page.goto('http://localhost/')
    const field = page.getByLabel('发送消息')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const draft = '请保留我的原文'
    await field.fill(draft)
    await field.press('Enter')
    await expect(field).toHaveValue(draft)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(button('发送')).toBeDisabled()
    await button('选择模型后发送消息').click()
    const picker = page.getByRole('dialog', { name: '选择会话模型' })
    await expect(picker).toContainText('还没有连接模型')
    await picker.getByRole('button', { name: '连接模型' }).click()
    await expect(button('新增模型')).toBeVisible()
    await button('返回对话').click()
    await expect(field).toHaveValue(draft)
    await button('建日程').click()
    const confirm = page.getByRole('dialog', { name: '插入提示词' })
    await expect(confirm).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(field).toHaveValue(draft)
    await page.getByText('工作流模板', { exact: true }).click()
    await button('周报摘要').click()
    await button('追加到末尾').click()
    await expect(field).toHaveValue(/^请保留我的原文\n请读取/)
    await field.fill('长'.repeat(32000))
    await button('建日程').click()
    await expect(button('追加到末尾')).toBeDisabled()
    await button('取消').click()
    await expect(field).toHaveValue('长'.repeat(32000))
    await button('建日程').click()
    await button('替换草稿').click()
    await expect(field).toHaveValue(/^明天下午/)
    await field.fill('count *')
    await expect(button('发送')).toBeEnabled()
    await expect(button('选择模型后发送消息')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(450)
  } finally {
    await host.close()
  }
})
