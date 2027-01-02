import type { Runtime } from './runtime.js'
import type { AnswerPreview, LocalModelNotice, WorkspaceRequest } from '@aria/contracts'
import { isId, type Scope } from '../platform/scope.js'
import { fingerprint } from '../platform/hash.js'

const invalid = (): never => {
  throw Error('INVALID_MESSAGE')
}

// Wait on the same durable cursor as SSE. Always subscribe before reading so a
// model claim or a commit racing the snapshot cannot fall between two polls.
async function events(runtime: Runtime, scope: Scope, after: number, last: string) {
  if (!Number.isSafeInteger(after) || after < 0 || after > 2147483647) invalid()
  const { promise, resolve } = Promise.withResolvers<void>()
  const notices: LocalModelNotice[] = []
  let preview: AnswerPreview | null = null
  const wake = () => resolve()
  const off = runtime.queries.subscribe(scope, wake)
  const local = runtime.localModels.subscribe(scope, (notice) => {
    notices.push(notice)
    wake()
  })
  const show = runtime.queries.subscribePreview(scope, (p) => {
    preview = p
    if (fingerprint(p) !== last) wake()
  })
  const timer = setTimeout(wake, 12000)
  try {
    let page = await runtime.queries.events(scope, after)
    if (!page.length && last === fingerprint(preview)) {
      await promise
      page = await runtime.queries.events(scope, after)
    }
    return { page, notices, preview, mark: fingerprint(preview) }
  } finally {
    clearTimeout(timer)
    off()
    local()
    show()
  }
}

// Both transports use the same conversation commands. Administrative and device
// commands are local-only and never accepted from an account on the network.
export function workspaceCommand(input: WorkspaceRequest) {
  const { method, url, assistant, body } = input
  if (
    !['main', 'life'].includes(assistant) ||
    typeof url !== 'string' ||
    url.length > 512 ||
    (method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body)))
  )
    return invalid()
  const key = method + ' ' + url
  if (
    [
      'GET session',
      'GET models',
      'GET plugins',
      'POST plugins',
      'POST assistant/leave',
      'GET conversations',
      'POST conversations',
    ].includes(key)
  )
    return
  const [parent, id, path, arg, ...extra] = url.split('/')
  if (parent !== 'conversations' || !isId(id) || id.startsWith('codex:') || extra.length) return invalid()
  if (method === 'GET' && (path === 'tools' || path === 'requests') && isId(arg)) return
  if (
    arg !== undefined ||
    ![
      'GET ',
      'DELETE ',
      'GET audit',
      'GET requests',
      'POST poll',
      'POST model',
      'POST history',
      'POST messages',
      'POST actions',
      'POST permission',
    ].includes(method + ' ' + (path ?? ''))
  )
    return invalid()
}

export async function runWorkspace(
  runtime: Runtime,
  userId: string,
  input: WorkspaceRequest,
  remote: boolean,
): Promise<unknown> {
  workspaceCommand(input)
  const { assistant: assistantId, method, url, modelRouteId, fileVersion = 0 } = input
  const principal = { userId, assistantId }
  const body = input.body as Record<string, unknown>
  const { commands, queries, plugins, modelSettings } = runtime
  if (remote && method === 'POST') {
    const change = (url === 'conversations' ? body.model : url.endsWith('/model') ? body : null) as {
      id?: unknown
      local?: unknown
    } | null
    if (change && (change.local !== undefined || String(change.id).startsWith('local:'))) throw Error('FORBIDDEN')
    if (url.endsWith('/messages') && !modelRouteId) throw Error('PROFILE_CHANGED')
  }
  switch (method + ' ' + url) {
    case 'GET session':
      return {
        authMode: remote ? 'account' : 'local',
        authenticated: true,
        csrf: '',
        settings: await runtime.settingsFor(assistantId),
        ...runtime.modelFor(assistantId),
      }

    case 'GET models': {
      const panel = await modelSettings.list(principal)
      return remote ? { ...panel, localModels: false, allowedOrigins: [], allowedProxies: [] } : panel
    }
    case 'GET plugins':
      return plugins.list(principal)
    case 'POST plugins':
      if (
        typeof body.id !== 'string' ||
        typeof body.enabled !== 'boolean' ||
        !Number.isSafeInteger(body.revision) ||
        Object.keys(body).length !== 3
      )
        return invalid()
      return plugins.change(principal, { id: body.id, enabled: body.enabled, revision: Number(body.revision) })
    case 'POST assistant/leave':
      return commands.leave(assistantId)
    case 'GET conversations':
      return queries.list(principal)
    case 'POST conversations':
      return body?.model
        ? modelSettings.select(principal, body.model as import('@aria/contracts').ConversationModelChange)
        : { conversationId: await commands.create(principal) }
  }
  const [, conversationId, path, arg] = url.split('/')
  if (!isId(conversationId)) return invalid()
  const scope = { ...principal, conversationId }
  if (path === 'tools' && isId(arg)) return queries.toolCall(scope, arg)
  if (path === 'requests' && isId(arg)) return runtime.log.detail(scope, arg)
  switch (method + ' ' + (path ?? '')) {
    case 'GET ':
      return queries.snapshot(scope)
    case 'DELETE ':
      return commands.remove(scope)
    case 'GET audit':
      return runtime.audit.search(scope)
    case 'GET requests':
      return runtime.log.search(scope)
    case 'POST poll':
      return events(runtime, scope, Number(body.after), String(body.mark))
    case 'POST history':
      return commands.organize(scope, body)
    case 'POST model':
      return (
        await modelSettings.select(scope, body as import('@aria/contracts').ConversationModelChange, conversationId)
      ).conversationModel
    case 'POST actions':
      return runtime.actions.act(scope, body as import('@aria/contracts').WriteAction)
    case 'POST permission':
      return commands.decide(scope, body as import('@aria/contracts').PermissionAction)
    case 'POST messages':
      if (remote && body.personal !== undefined) throw Error('FORBIDDEN')
      if (
        typeof body.clientMessageId !== 'string' ||
        typeof body.text !== 'string' ||
        !Number.isSafeInteger(fileVersion) ||
        fileVersion < 0 ||
        (modelRouteId !== undefined && typeof modelRouteId !== 'string')
      )
        return invalid()
      return commands.submit(
        scope,
        body.clientMessageId,
        body.text,
        modelRouteId,
        fileVersion,
        body.reasoningEffort as import('@aria/contracts').ReasoningEffort | undefined,
        body.personal,
        body as import('@aria/contracts').StepOptions,
      )
    default:
      throw Error('NOT_FOUND')
  }
}
