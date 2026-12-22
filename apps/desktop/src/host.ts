import { Coordinator } from './handoff/coordinator.js'
import { CodexDelivery } from './handoff/codex.js'
import { directContext, directSource, directTarget } from './handoff/direct.js'
import { recipients } from './handoff/recipient.js'
import { Usage } from './usage.js'
import { createRuntime, owner } from '@aria/assistant-core'
import { effortsFor } from '@aria/contracts/reasoning'
import { noModel } from '@aria/assistant-core/providers'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { isId } from '@aria/assistant-core/platform/scope'
import { runWorkspace } from '@aria/assistant-core/workspace'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import type { WorkspaceRequest, DeviceChange, ModelDraft } from '@aria/contracts'
import { createHmac, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Library, ImportPreviews } from '@aria/assistant-core/distribution/client'
import { runPluginTool } from './plugin-tools.js'
import { CodexHost } from './codex/host.js'
import { Gateways } from './codex/gateway.js'
import type { NativeCodex } from './codex/rpc.js'
import { MemoryPlugin } from './plugins/memory/index.js'
import { Connection } from './connection.js'

type Draft = { localId: string; version: string; profile: ModelDraft }
type Request = WorkspaceRequest & { workspaceId?: string }
const invalid = (): never => {
  throw Error('INVALID_MESSAGE')
}

export async function openHost(
  directory: string,
  plugins: string,
  publicKey: string,
  seed: Buffer,
  native: NativeCodex | null = null,
) {
  if (!/^[a-f0-9]{64}$/.test(publicKey) || seed.length !== 32) throw Error('INVALID_HOST')
  const derive = (purpose: string) => createHmac('sha256', seed).update(purpose).digest()
  const connection = new Connection(directory, derive('workspace'))
  await connection.load()
  const library = new Library(directory, undefined, derive('local-plugins'), 'desktop')
  // Never reread a mutable source path between preview and confirmation.
  const pending = new ImportPreviews()
  await library.load()
  const db = new Database(await createPgliteDriver(join(directory, 'postgres')))
  const usage = new Usage(db)
  await usage.init()
  const memory = new MemoryPlugin(db, derive('personal-context'), usage)
  const draftsKey = derive('model-drafts')
  let handoffs: Coordinator
  const handoff = directContext(() => handoffs)
  const runtime = await createRuntime(db, noModel, plugins, ['writing', 'clock', 'reports', 'files', 'calendar'], {
    handoff,
    conversationPlugin: memory,
    bindings: [
      'clock.now',
      'reports.read',
      'reports.search',
      'files.search',
      'files.read',
      'calendar.free_busy',
      'calendar.create',
    ],
    installedSkills: library.skills,
    runPluginTool,
    receiptKey: derive('receipts'),
    localDeviceKey: publicKey,
  })
  await db
    .sql()
    .query(
      'CREATE TABLE IF NOT EXISTS desktop_drafts(id text PRIMARY KEY,version text NOT NULL,payload jsonb NOT NULL)',
    )
  let wake: NodeJS.Timeout | undefined
  let checking = Promise.resolve()
  let closing = false
  function schedule(delay = 100) {
    if (closing || wake) return
    wake = setTimeout(() => {
      wake = undefined
      checking = checking
        .then(async () => {
          if (closing || connection.status().remote || connection.status().damaged) return
          await handoffs.recover()
          if (await handoffs.store.needsCheck()) schedule(3000)
        })
        .catch(() => {})
    }, delay)
    wake.unref()
  }
  const codex = new CodexHost(
    db,
    derive('codex-sessions'),
    native,
    () => connection.assertWorkspace(),
    directory,
    runtime.textSkills,
    new Gateways(drafts, derive('codex-gateways')),
    runtime.codexTools,
    usage,
    (assistant, id) => handoffs.remove(assistant, id, 'codex'),
    schedule,
    new CodexDelivery(() => handoffs.store),
  )
  await codex.init()
  handoffs = new Coordinator(db, derive('handoffs'), {
    source: (a, id, queued) => codex.handoffSource(a, id, queued),
    directSource: directSource(runtime, (scope) => memory.hasReferences(scope)),
    codex,
    resolve: recipients(runtime, drafts),
    ...directTarget(runtime),
  })
  await handoffs.init()
  if (!connection.status().remote && !connection.status().damaged) await handoffs.recover()
  if (await handoffs.store.needsCheck()) schedule(3000)
  await runtime.start()
  async function drafts() {
    const result = await db
      .sql()
      .query<{ id: string; version: string; payload: Record<string, unknown> }>(
        'SELECT * FROM desktop_drafts ORDER BY id',
      )
    return result.rows.map(({ id, version, payload }) => JSON.parse(unprotect(draftsKey, id + ':' + version, payload)))
  }
  async function save({ localId, expected, next }: { localId: string; expected?: string; next?: Draft }) {
    if (
      !isId(localId) ||
      (expected !== undefined && !isId(expected)) ||
      (next && (next.localId !== localId || !isId(next.version) || !next.profile))
    )
      invalid()
    await db.transaction(async () => {
      const row = (
        await db
          .sql()
          .query<{ version: string }>('SELECT version FROM desktop_drafts WHERE id=$1 FOR UPDATE', [localId])
      ).rows[0]
      if (row?.version !== expected) throw Error('STALE_REVISION')
      if (!next) await db.sql().query('DELETE FROM desktop_drafts WHERE id=$1', [localId])
      else
        await db
          .sql()
          .query(
            'INSERT INTO desktop_drafts VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET version=excluded.version,payload=excluded.payload',
            [
              localId,
              next.version,
              JSON.stringify(protect(draftsKey, localId + ':' + next.version, JSON.stringify(next))),
            ],
          )
    })
  }
  // This is a command allowlist. The renderer never owns a user ID, a device
  // socket, an executor handle, a file path to the database or an arbitrary URL.
  async function request(input: Request, project?: string): Promise<unknown> {
    const { assistant: assistantId, url, method } = input
    if (!['main', 'life'].includes(assistantId) || typeof url !== 'string' || url.length > 1024) invalid()
    if (url === 'workspace' && method === 'GET') return connection.status()
    connection.assertWorkspace(input.workspaceId)
    if (url.startsWith('handoff/')) {
      if (input.workspaceId !== undefined || connection.status().damaged) throw Error('FORBIDDEN')
      const result = await handoffs.request(input)
      if (url === 'handoff/start' && 'status' in result) {
        if (result.status === 'pending') schedule()
        if (result.status === 'departing') schedule(3000)
      }
      connection.assertWorkspace()
      return result
    }
    if (url === 'workspace' && method === 'POST') {
      handoffs.beforeSwitch()
      codex.beforeSwitch()
      pending.clear()
      const result = await connection.change(input.body)
      schedule()
      return result
    }
    if (url === 'usage') {
      if (input.workspaceId !== undefined || connection.status().damaged) throw Error('FORBIDDEN')
      if (method === 'POST') return usage.record(assistantId, input.body)
      if (method !== 'GET') return invalid()
      const counts = await usage.read(assistantId)
      connection.assertWorkspace()
      return counts
    }
    const selection = (input.body as { personal?: unknown } | undefined)?.personal
    const memoryRequest = memory.matches(url)
    if (memoryRequest || selection !== undefined) {
      if (input.workspaceId !== undefined || connection.status().damaged) throw Error('FORBIDDEN')
      if (memoryRequest) {
        const result = await memory.request(input, runtime.codexTools)
        connection.assertWorkspace()
        return result
      }
      if (method !== 'POST' || (url !== 'agent/send' && !/^conversations\/[^/]+\/messages$/.test(url))) return invalid()
    }
    if (url.startsWith('agent/')) {
      if (input.workspaceId !== undefined || connection.status().damaged) throw Error('FORBIDDEN')
      const extension = selection === undefined ? undefined : await memory.codex(input, selection)
      connection.assertWorkspace()
      const id = (input.body as { id: string } | undefined)?.id
      const run = () => codex.request(input, project, extension)
      const result = id ? await handoffs.sourceCommand(assistantId, id, url, run) : await run()
      connection.assertWorkspace()
      if (url === 'agent/list' && result && 'items' in result) {
        const links = await handoffs.links(assistantId, 'codex')
        connection.assertWorkspace()
        return { ...result, items: result.items.map((item) => ({ ...item, ...links(item.id) })) }
      }
      if (id && result && 'id' in result && result.id === id && 'entries' in result && Array.isArray(result.entries)) {
        const links = await handoffs.links(assistantId, 'codex', id)
        connection.assertWorkspace()
        return { ...result, ...links(id) }
      }
      if (url === 'agent/remove') await memory.forget(assistantId, (input.body as { id: string }).id)
      connection.assertWorkspace()
      return result
    }
    if (input.workspaceId) return connection.request(input)
    const principal = { ...owner, assistantId }
    const body = input.body as Record<string, unknown>
    const { devices, localModels } = runtime
    switch (method + ' ' + url) {
      case 'POST library/preview': {
        if (typeof body?.raw !== 'string') return invalid()
        const preview = await library.previewLocal(body.raw)
        connection.assertWorkspace()
        pending.add(assistantId, 'local', preview, body.raw, body.batch ?? undefined)
        return preview
      }
      case 'POST library/confirm': {
        const selected = pending.take(assistantId, 'local', body)
        if (selected) return library.installBatch(assistantId, selected.items, selected.enable)
        return
      }
      case 'GET library':
        return library.panel(assistantId)
      case 'POST library':
        return library.change(assistantId, body as import('@aria/contracts').RegistryAction)
      case 'GET drafts':
        return drafts()
      case 'POST drafts/import': {
        const p = body.profile as ModelDraft
        if (
          !p ||
          typeof p.name !== 'string' ||
          !p.name.trim() ||
          p.name.length > 64 ||
          !['openai', 'openai-responses', 'anthropic', 'codex'].includes(p.format) ||
          (p.reasoningEffort !== undefined && !effortsFor(p.format).includes(p.reasoningEffort)) ||
          typeof p.baseUrl !== 'string' ||
          !URL.canParse(p.baseUrl) ||
          p.proxy ||
          typeof p.model !== 'string' ||
          !p.model.trim() ||
          !Number.isSafeInteger(p.contextWindow) ||
          !Number.isSafeInteger(p.maxOutputTokens) ||
          p.contextWindow <= p.maxOutputTokens ||
          p.maxOutputTokens < 1 ||
          (p.apiKey !== undefined && typeof p.apiKey !== 'string')
        )
          invalid()
        const url = new URL(p.baseUrl)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
          invalid()
        const localId = randomUUID(),
          version = randomUUID()
        const models = Array.isArray(body.models)
          ? body.models.slice(0, 100).map((m) => {
              if (!m || typeof m.model !== 'string' || !m.model.trim() || m.model.length > 160) invalid()
              if (m.reasoningEffort !== undefined && !effortsFor(p.format).includes(m.reasoningEffort)) invalid()
              return {
                model: m.model,
                binding: randomUUID(),
                ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
              }
            })
          : []
        const profile = {
          name: p.name,
          model: p.model,
          ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
          baseUrl: p.baseUrl,
          format: p.format,
          contextWindow: p.contextWindow,
          maxOutputTokens: p.maxOutputTokens,
          proxy: '',
          apiKey: p.apiKey ?? '',
          anthropicVersion: p.anthropicVersion ?? '2023-06-01',
        }
        const next = { localId, version, binding: version, profile, models, published: false, serverRevision: 0 }
        await db.transaction(async () => {
          if ((await drafts()).some((item) => item.profile.name === p.name)) throw Error('DUPLICATE_MODEL_NAME')
          await save({ localId, next })
        })
        return
      }
      case 'POST drafts':
        return save(body as Parameters<typeof save>[0])
      case 'POST models/test':
        if (body.target !== 'main' && body.target !== 'compact') return invalid()
        return runtime.probe.test(body.target, assistantId)
      case 'GET devices':
        return devices.status(principal)
      case 'POST devices/choose-directory':
        if (!Number.isSafeInteger(body.revision)) invalid()
        return devices.chooseDirectory(principal, Number(body.revision))
      case 'POST devices/directories':
        return devices.browse(principal, body as import('@aria/contracts').DirectoryQuery)
      case 'POST devices/change': {
        const key = (
          { permissions: 'enabled', bind: 'rootId', unbind: 'rootId', revokeGrant: 'grantId' } as Record<string, string>
        )[String(body.kind)]
        if (
          !key ||
          !Object.hasOwn(body, key) ||
          Object.keys(body).length !== 3 ||
          !Number.isSafeInteger(body.revision) ||
          (key === 'enabled' ? typeof body.enabled !== 'boolean' : !isId(body[key]))
        )
          invalid()
        return devices.change(principal, body as DeviceChange)
      }
      case 'POST conversations/directory':
        return {
          conversationId: await devices.selectDirectory(principal, body as import('@aria/contracts').FileScopeChange),
        }
    }
    const [parent, conversationId, path, arg, op, ...extra] = url.split('/')
    if (parent === 'conversations' && conversationId?.startsWith('codex:')) throw Error('FORBIDDEN')
    const mutation =
      parent === 'conversations' && isId(conversationId) && method !== 'GET' && path !== 'poll' && path !== 'local'
    const run = async () => {
      connection.assertWorkspace()
      if (mutation) await handoff.check({ ...principal, conversationId }, path === 'model')
      if (parent === 'conversations' && isId(conversationId) && !extra.length && method === 'POST') {
        const scope = { ...principal, conversationId }
        if (path === 'local' && isId(arg)) {
          if (op === 'claim' && typeof body.routeId === 'string') {
            const draftVersion = await handoff.claimVersion(scope)
            connection.assertWorkspace()
            const job = localModels.claim(scope, arg, body.routeId)
            return job ? { ...job, ...(draftVersion && { draftVersion }) } : {}
          }
          if (op === 'result') return localModels.deliver(scope, arg, body as import('@aria/contracts').LocalModelChunk)
        }
        if (path === 'directory' && arg === undefined)
          return {
            conversationId: await devices.selectDirectory(
              principal,
              body as import('@aria/contracts').FileScopeChange,
              conversationId,
            ),
          }
      }
      const result = await runWorkspace(runtime, owner.userId, input, false)
      if (method === 'GET' && url === 'conversations') {
        const links = await handoffs.links(assistantId, 'direct')
        return (result as import('@aria/contracts').ConversationItem[]).map((item) => ({
          ...item,
          ...links(item.conversationId),
        }))
      }
      if (method === 'GET' && parent === 'conversations' && isId(conversationId) && path === undefined)
        return {
          ...(await memory.annotate(
            { ...principal, conversationId },
            result as import('@aria/contracts').ChatSnapshot,
          )),
          ...(await handoffs.links(assistantId, 'direct', conversationId))(conversationId),
        }
      return result
    }
    return mutation
      ? handoffs.directCommand(assistantId, conversationId, method, run, path === 'messages' && body?.text === '/stop')
      : run()
  }
  return {
    runtime,
    request,
    async close() {
      closing = true
      clearTimeout(wake)
      await checking
      await codex.close()
      await runtime.stop()
      await db.close()
    },
  }
}
