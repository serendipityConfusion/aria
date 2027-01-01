import { test, expect } from 'vitest'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { openHost } from './host.js'
import { originOf } from './connection.js'
import { owner } from '@aria/assistant-core'
import type { WorkspaceStatus } from '@aria/contracts'

test('只允许指定的 Aria Web 来源，不跟随重定向或从网页继承凭据', () => {
  for (const origin of [
    'http://example.org',
    'https://test@example.org',
    'https://example.org/api',
    'file:///',
    'https://example.org?key=value',
  ]) {
    expect(() => originOf(origin)).toThrow('INVALID_CONNECTION')
  }
})
test('默认空模型，登录切换隔离工作区，离线不回退，退出恢复本机历史与加密配置', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-host-'))
  const seed = randomBytes(32)
  const token = randomBytes(32).toString('hex')
  const calls: string[] = []
  const web = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    calls.push(raw)
    if (req.url === '/api/workspace/v1/login') {
      if (body.password !== 'temporary-password') return res.writeHead(401).end('{}')
      return res.end(JSON.stringify({ protocol: 1, username: 'alice', token }))
    }
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end('{}')
    if (req.url === '/api/workspace/v1/logout') return res.end('{"ok":true}')
    res.end(
      JSON.stringify({
        data:
          body.url === 'session'
            ? { authenticated: true, model: 'remote-gpt', modelRouteId: 'remote', settings: {} }
            : ['remote'],
      }),
    )
  })
  web.listen(0, '127.0.0.1')
  await once(web, 'listening')
  const addr = web.address()
  if (!addr || typeof addr === 'string') throw Error()
  const open = () => openHost(dir, '../../plugins', '1'.repeat(64), seed)
  let host = await open()
  const request = (url: string, body?: unknown, workspaceId?: string) =>
    host.request({
      url,
      method: body ? 'POST' : 'GET',
      assistant: 'main',
      body,
      ...(workspaceId ? { workspaceId } : {}),
    })
  try {
    expect(await request('workspace')).toEqual({ remote: null })
    expect(await request('agent/list')).toMatchObject({ available: false, items: [] })
    expect(await request('session')).toMatchObject({ profile: 'unconfigured', model: '' })
    expect(await request('models')).toMatchObject({ profiles: [] })
    expect(calls).toEqual([])
    const conversationId = await host.runtime.commands.create(owner)
    const scope = { ...owner, conversationId }
    await expect(host.runtime.commands.submit(scope, randomUUID(), 'hello')).rejects.toThrow('MODEL_REQUIRED')
    expect((await host.runtime.queries.snapshot(scope)).messages).toEqual([])
    await expect(
      host.runtime.modelSettings.select(owner, {
        id: 'demo',
        confirm: true,
        revision: 0,
        modelRouteId: 'unconfigured',
      }),
    ).rejects.toThrow('INVALID_MODEL_CONFIG')
    const credentials = { origin: 'http://127.0.0.1:' + addr.port, username: 'alice', password: 'temporary-password' }
    await expect(request('workspace', { ...credentials, password: 'invalid' })).rejects.toThrow('CONNECTION_DENIED')
    expect(await request('workspace')).toEqual({ remote: null })
    const draft = { localId: randomUUID(), version: randomUUID(), profile: { name: 'my model', apiKey: 'private-key' } }
    await request('drafts', { localId: draft.localId, next: draft })
    await expect(request('drafts', { localId: draft.localId, next: draft })).rejects.toThrow('STALE_REVISION')
    const duplicate = { ...draft, localId: randomUUID(), version: randomUUID() }
    await expect(request('drafts', { localId: duplicate.localId, next: duplicate })).rejects.toThrow(
      'DUPLICATE_MODEL_NAME',
    )
    for (const url of ['drafts/import', 'models', 'devices/code'])
      await expect(
        request(url, {
          profile: {
            ...draft.profile,
            name: 'legacy',
            baseUrl: 'https://example.invalid/v1',
            model: 'x',
            format: 'openai',
            contextWindow: 8192,
            maxOutputTokens: 1024,
          },
        }),
      ).rejects.toThrow('INVALID_MESSAGE')
    const [saved] = (await request('personal', {
      action: 'save',
      entry: { kind: 'profile', text: 'local-only-personal', pinned: false },
    })) as import('@aria/contracts').PersonalItem[]
    expect(saved?.text).toBe('local-only-personal')
    const binding = 'local:' + randomUUID()
    const price = { input: '0.000001', output: '0', currency: 'USD' }
    await request('usage/price', { binding, price })
    expect(await request('usage/prices', {})).toEqual([{ binding, price }])
    expect(await host.request({ assistant: 'life', url: 'usage/prices', method: 'POST', body: {} })).toEqual([])
    for (const input of ['-1', '1e3', '0.0000001', '1000000000', 0]) {
      await expect(request('usage/price', { binding, price: { ...price, input } })).rejects.toThrow('INVALID_MESSAGE')
    }
    await expect(request('usage/ledger', { before: '9223372036854775808' })).rejects.toThrow('INVALID_MESSAGE')
    expect(await request('usage/ledger', {})).toEqual({ rows: [], more: false, prices: [{ binding, price }] })
    await request('usage/price', { binding, price: null })
    expect(await request('usage/ledger', {})).toMatchObject({ prices: [] })
    expect(await request('usage/today')).toBe(0)
    await expect(request('usage/today', { metric: 'shown' })).rejects.toThrow('INVALID_MESSAGE')
    await request('usage', { metric: 'shown' })
    await expect(request('usage', { metric: 'attached', text: 'private' })).rejects.toThrow('INVALID_MESSAGE')
    expect(await request('usage')).toMatchObject({
      shown: 1,
      attached: 0,
      memories: 1,
      files: 0,
      calendar: 0,
      turns: 0,
    })
    expect(await host.request({ assistant: 'life', url: 'usage', method: 'GET' })).toMatchObject({
      shown: 0,
      memories: 0,
    })
    const status = (await request('workspace', credentials)) as WorkspaceStatus
    const id = status.remote!.id
    expect(JSON.stringify(status)).not.toContain(token)
    const encrypted = await readFile(join(dir, 'workspace.enc'), 'utf8')
    for (const field of [token, credentials.password, credentials.username]) expect(encrypted).not.toContain(field)
    await expect(request('conversations')).rejects.toThrow('WORKSPACE_CHANGED')
    await expect(request('drafts', undefined, id)).rejects.toThrow('INVALID_MESSAGE')
    await expect(request('devices', undefined, id)).rejects.toThrow('INVALID_MESSAGE')
    for (const local of [
      'extensions',
      'shell/tools',
      'shell/jobs',
      'shell/settings',
      'usage/ledger',
      'usage/today',
      'usage/price',
      'usage/prices',
    ]) {
      await expect(request(local, undefined, id)).rejects.toThrow('FORBIDDEN')
      await expect(request(local, { secret: 'private-system-setting' }, id)).rejects.toThrow('FORBIDDEN')
    }
    expect(calls.join('')).not.toContain('private-system-setting')
    await expect(request('personal', undefined, id)).rejects.toThrow('FORBIDDEN')
    for (const route of ['personal/stamp', 'personal/state', 'usage', 'personal/embedding-input'])
      await expect(request(route, undefined, id)).rejects.toThrow('FORBIDDEN')
    await expect(request('personal/automatic', { enabled: true, version: null }, id)).rejects.toThrow('FORBIDDEN')
    await expect(
      request(
        'personal',
        { action: 'save', entry: { kind: 'profile', text: 'local-only-personal', pinned: false } },
        id,
      ),
    ).rejects.toThrow('FORBIDDEN')
    await expect(request('conversations/' + conversationId + '/messages', { personal: [saved] }, id)).rejects.toThrow(
      'FORBIDDEN',
    )
    expect(calls.join('')).not.toContain('local-only-personal')
    for (const action of ['preview', 'start', 'cancel'])
      await expect(request('handoff/' + action, { text: 'local-only-transfer' }, id)).rejects.toThrow('FORBIDDEN')
    await expect(request('handoff/status?id=' + randomUUID(), undefined, id)).rejects.toThrow('FORBIDDEN')
    expect(calls.join('')).not.toContain('local-only-transfer')
    await expect(request('agent/list', undefined, id)).rejects.toThrow('FORBIDDEN')
    await expect(request('agent/send', { text: 'local-only-agent' }, id)).rejects.toThrow('FORBIDDEN')
    for (const action of ['resources', 'servers', 'configure', 'login', 'logout', 'cancelLogin'])
      await expect(request('agent/' + action, { id: 'local-only-agent' }, id)).rejects.toThrow('FORBIDDEN')
    await expect(request('agent/list')).rejects.toThrow('WORKSPACE_CHANGED')
    expect(calls.join('')).not.toContain('local-only-agent')
    await expect(request('library/preview', { raw: 'private-plugin' }, id)).rejects.toThrow('INVALID_MESSAGE')
    await expect(request('library/confirm', { confirm: true }, id)).rejects.toThrow('INVALID_MESSAGE')
    expect(calls.join('')).not.toContain('private-plugin')
    expect(await request('conversations', undefined, id)).toEqual(['remote'])
    expect(calls.join('')).not.toContain('private-key')
    await host.close()
    host = await open()
    expect(await request('workspace')).toEqual(status)
    expect(await request('session', undefined, id)).toMatchObject({ model: 'remote-gpt' })
    web.close()
    await expect(request('conversations', undefined, id)).rejects.toThrow('CONNECTION_FAILED')
    await request('workspace', { logout: true }, id)
    await expect(request('conversations', undefined, id)).rejects.toThrow('WORKSPACE_CHANGED')
    await expect(readFile(join(dir, 'workspace.enc'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await request('conversations')).toMatchObject([{ conversationId }])
    expect(await request('personal')).toEqual([saved])
    expect(await request('drafts')).toEqual([draft])
  } finally {
    web.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('本机插件预览与确认绑定，离线持久化且各助手独立启用，同版本不能覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-offline-plugin-'))
  const seed = randomBytes(32)
  const open = () => openHost(dir, '../../plugins', '1'.repeat(64), seed)
  let host = await open()
  const raw = await readFile('../registry/examples/minutes.json', 'utf8')
  const request = (url: string, body?: unknown, assistant: 'main' | 'life' = 'main') =>
    host.request({ assistant, method: body ? 'POST' : 'GET', url, body })
  const preview = async (text: string) =>
    (await request('library/preview', { raw: text })) as import('@aria/contracts').LocalPluginPreview
  const confirm = (digest: string, accept = true, assistant: 'main' | 'life' = 'main') =>
    request('library/confirm', { digest, confirm: accept }, assistant)
  try {
    await expect(preview('bad')).rejects.toThrow('INVALID_LOCAL_PLUGIN')
    await expect(preview('x'.repeat(1048577))).rejects.toThrow('PLUGIN_TOO_LARGE')
    await expect(preview(raw.replaceAll('minutes', 'clock'))).rejects.toThrow('INVALID_LOCAL_PLUGIN')
    await expect(preview(raw.replaceAll('skills/record.md', '../record.md'))).rejects.toThrow('INVALID_LOCAL_PLUGIN')
    const plugin = await preview(raw)
    expect(plugin.skills[0]?.instructions).toContain('按结论和待办整理')
    await expect(confirm(plugin.digest, true, 'life')).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    await confirm(plugin.digest, false)
    await expect(confirm(plugin.digest)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    expect(await request('library')).toMatchObject({ source: null, installed: [] })
    await preview(raw)
    await expect(confirm('changed')).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    expect(await confirm(plugin.digest)).toMatchObject({ installed: [{ id: 'minutes', active: false, local: true }] })
    await expect(confirm(plugin.digest)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    await expect(preview(raw)).rejects.toThrow('PLUGIN_ALREADY_INSTALLED')
    await expect(preview(raw.replace('按结论和待办整理', '换了内容'))).rejects.toThrow('IMMUTABLE_VERSION')
    await request('library', { kind: 'enable', digest: plugin.digest })
    expect((await host.runtime.settingsFor('main')).plugins).toContain('minutes')
    expect((await host.runtime.settingsFor('life')).plugins).not.toContain('minutes')
    expect((await host.runtime.textSkills('main')).map((s) => s.id)).toContain('minutes.record')
    expect((await host.runtime.textSkills('life')).map((s) => s.id)).not.toContain('minutes.record')
    await host.close()
    const disk = await readFile(join(dir, 'library.json'), 'utf8')
    expect(disk).not.toContain('按结论和待办整理')
    host = await open()
    expect(await request('library')).toMatchObject({ installed: [{ active: true, version: '1.0.0' }] })
    expect(await request('library', undefined, 'life')).toMatchObject({ installed: [{ active: false }] })
    const updated = await preview(raw.replace('1.0.0', '1.1.0'))
    await confirm(updated.digest)
    await request('library', { kind: 'enable', digest: updated.digest })
    expect(await request('library')).toMatchObject({ installed: [{ active: false }, { active: true }] })
    await request('library', { kind: 'enable', digest: plugin.digest })
    expect(await request('library')).toMatchObject({ installed: [{ active: true }, { active: false }] })
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('较早的 CLI 允许创建和发送，实际协议不兼容时停止该回合', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-cli-check-'))
  const binary = join(dir, 'codex')
  await writeFile(
    binary,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.80.0"; exit 0; fi
[ "$1" = "app-server" ] || exit 1
read -r frame
echo "$frame" > "$HOME/first-frame"
echo '{"id":1,"error":{"code":-32601,"message":"unsupported"}}'
cat >/dev/null
`,
    { mode: 0o700 },
  )
  const host = await openHost(dir, '../../plugins', '1'.repeat(64), randomBytes(32), {
    binary,
    home: dir,
    codexHome: dir,
  })
  try {
    const post = (url: string, body: unknown) => host.request({ assistant: 'main', method: 'POST', url, body })
    expect(await host.request({ assistant: 'main', url: 'agent/list', method: 'GET' })).toMatchObject({
      available: true,
      compatibility: { version: '0.80.0', status: 'old', warning: expect.stringContaining('尚未验证') },
      items: [],
    })
    const { id, revision } = (await post('agent/create', { workspace: 'scratch' })) as { id: string; revision: number }
    await expect(post('agent/transcript', { id })).rejects.toThrow('NOT_FOUND')
    const sent = await post('agent/send', { id, revision, text: '测试', messageId: randomUUID() })
    expect(sent).toMatchObject({ id })
    await expect
      .poll(async () => ((await post('agent/poll', { id, revision: -1 })) as { status: string }).status)
      .toBe('failed')
    const transcript = await post('agent/transcript', { id })
    expect(transcript).toMatchObject({
      id,
      entries: expect.arrayContaining([expect.objectContaining({ kind: 'user', text: '测试' })]),
    })
    expect(transcript).not.toHaveProperty('settings')
    await expect(
      host.request({ assistant: 'life', method: 'POST', url: 'agent/transcript', body: { id } }),
    ).rejects.toThrow('NOT_FOUND')
    expect(JSON.parse(await readFile(join(dir, 'first-frame'), 'utf8'))).toMatchObject({ method: 'initialize' })
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test.each([
  ['0.80.0', 'old'],
  ['0.179.0', 'verified'],
  ['99.0.0', 'unknown'],
])(
  'CLI %s 仅探测版本，普通助手不创建线程或登录',
  async (version, status) => {
    const dir = await mkdtemp(join(tmpdir(), 'aria-cli-optional-'))
    const binary = join(dir, 'codex')
    await writeFile(binary, '#!/bin/sh\necho "$*" >> "$HOME/calls"\necho "codex-cli ' + version + '"\n', {
      mode: 0o700,
    })
    const host = await openHost(dir, '../../plugins', '1'.repeat(64), randomBytes(32), {
      binary,
      home: dir,
      codexHome: dir,
    })
    try {
      expect(await host.request({ assistant: 'main', method: 'GET', url: 'agent/list' })).toMatchObject({
        available: true,
        compatibility: { version, status },
      })
      expect(await host.request({ assistant: 'main', method: 'GET', url: 'session' })).toMatchObject({
        profile: 'unconfigured',
      })
      expect(await host.request({ assistant: 'main', method: 'GET', url: 'personal' })).toEqual([])
      expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('--version\n')
    } finally {
      await host.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
  30000,
)
