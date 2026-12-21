import { test, expect } from '@playwright/test'
import { modelStore, rankModels, switchAllowed } from '../apps/web/src/model-preferences.js'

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
test('绑定后跨引擎、配置和网关切换受限；同一网关可改强度', () => {
  const a = { providerId: 'codex:local', model: 'same' }
  const b = { providerId: 'gateway:local:id', model: 'same', binding: 'id' }
  const direct = { providerId: 'server:e', model: 'same' }
  expect(switchAllowed(direct, a, false)).toBeTruthy()
  for (const next of [b, direct, { ...a, providerId: 'codex:aria' }]) expect(switchAllowed(a, next, true)).toBeFalsy()
  expect(switchAllowed(b, a, true)).toBeFalsy()
  expect(switchAllowed(b, { ...b, effort: 'high' }, true)).toBeTruthy()
  expect(switchAllowed(a, { ...a, model: 'another' }, true)).toBeTruthy()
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
  let gatewayId = 'original'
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
              defaultModel: 'same',
              defaultEffort: 'high',
              models: [{ id: 'same', label: 'same', efforts: ['low', 'high'], defaultEffort: 'high' }],
              gateways: [
                {
                  id: gatewayId,
                  name: '网关',
                  model: 'same',
                  baseUrl: 'https://example.org/v1',
                  format: 'openai-responses',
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
      return route.fulfill({ path: join('apps/web/dist', path === '/' ? 'index.html' : path) })
    })
    await page.goto('http://localhost/')
    const picker = page.getByRole('button', { name: '选择会话模型' })
    await expect(picker).toContainText('选择模型')
    await page.locator('.composer textarea').fill('保留草稿')
    await picker.click()
    await page.locator('[data-provider="codex:aria"] [data-model="same"]').click()
    await page.getByRole('button', { name: '选用模型' }).click()
    await expect(page.locator('.agent-room .note')).toContainText('独立 Codex')
    await expect(page.locator('.composer textarea')).toHaveValue('保留草稿')
    await picker.click()
    const row = page.locator('[data-provider="gateway:local:original"]')
    await row.locator('[data-model]').click()
    await expect(page.locator('.picker-impact')).toContainText('https://example.org/v1/responses')
    await row.locator('.set-default').click()
    await expect(page.locator('.agent-room .note')).toContainText('独立 Codex')
    await page.reload()
    await expect(page.locator('.agent-room .note')).toContainText('网关')
    gatewayId = 'changed'
    await page.reload()
    await expect(picker).toContainText('默认模型不可用')
    // A legacy new-chat URL must not override an unavailable default.
    await page.goto('http://localhost/?agent=new')
    await expect(picker).toContainText('默认模型不可用')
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
