import type { SessionInfo, Workspace, WorkspaceRequest, WorkspaceStatus } from '@aria/contracts'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import { workspaceCommand } from '@aria/assistant-core/workspace'
import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

type Saved = Workspace & { token: string }
export function originOf(origin: unknown) {
  const url = typeof origin === 'string' && origin.length < 1024 && !/[?#\\\s]/.test(origin) && URL.parse(origin)
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('INVALID_CONNECTION')
  return url.origin
}
function validUser(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(value)
}
async function post(
  origin: string,
  action: 'login' | 'logout' | 'request',
  body: object,
  token?: string,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(action === 'logout' ? 3000 : action === 'login' ? 10000 : 35000)
  const response = await fetch(origin + '/api/workspace/v1/' + action, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      'Content-Type': 'application/json',
      'X-Aria-Client': 'workspace-v1',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  }).catch(() => {
    throw Error('CONNECTION_FAILED')
  })
  if (!response.body) throw Error('CONNECTION_FAILED')
  let raw = ''
  try {
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      raw += chunk
      if (raw.length > 16 * 1024 * 1024) throw Error()
    }
  } catch {
    throw Error('CONNECTION_FAILED')
  }
  const value = (() => {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  })()
  if (response.status === 401) throw Error(action === 'login' ? 'CONNECTION_DENIED' : 'WORKSPACE_EXPIRED')
  if (response.status === 429) throw Error('RATE_LIMITED')
  if (!response.ok || !value || typeof value !== 'object')
    throw Error(
      action === 'request' && typeof value?.code === 'string' && /^[A-Z_]{2,64}$/.test(value.code)
        ? value.code
        : 'CONNECTION_FAILED',
    )
  return value
}

// The renderer holds only a non-secret workspace generation. A pending local
// request can never be rerouted to a newly logged-in account (or vice versa).
export class Connection {
  private saved: Saved | null = null
  private stopped = new AbortController()
  private changing = false
  private damaged = false
  private path: string
  constructor(
    directory: string,
    private key: Buffer,
  ) {
    this.path = join(directory, 'workspace.enc')
  }
  async load() {
    try {
      const sealed = JSON.parse(await readFile(this.path, 'utf8'))
      const saved: Saved = JSON.parse(unprotect(this.key, 'workspace.v1', sealed))
      if (!validUser(saved.username) || !saved.id || !/^[0-9a-f]{64}$/.test(saved.token)) throw Error()
      this.saved = { ...saved, origin: originOf(saved.origin) }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.damaged = true
    }
  }
  status(): WorkspaceStatus {
    const s = this.saved
    return {
      remote: s ? { username: s.username, origin: s.origin, id: s.id } : null,
      ...(this.damaged ? { damaged: true } : {}),
    }
  }
  assertWorkspace(id?: string) {
    if (this.changing || this.saved?.id !== id) throw Error('WORKSPACE_CHANGED')
  }
  async request(input: WorkspaceRequest) {
    const target = this.saved
    if (!target) throw Error('WORKSPACE_CHANGED')
    workspaceCommand(input)
    const { url, assistant, method, body, modelRouteId, fileVersion } = input
    const result = await post(
      target.origin,
      'request',
      { url, assistant, method, body, modelRouteId, fileVersion },
      target.token,
      this.stopped.signal,
    )
    this.assertWorkspace(target.id)
    if (!Object.hasOwn(result, 'data')) throw Error('CONNECTION_FAILED')
    return result.data
  }
  async change(value: unknown) {
    if (this.changing) throw Error('WORKSPACE_CHANGED')
    this.changing = true
    const previous = this.saved
    let next: Saved | null = null
    try {
      const { origin, username, password, logout } = (value ?? {}) as Record<string, unknown>
      if (logout === true) {
        await rm(this.path, { force: true })
      } else {
        const base = originOf(origin)
        if (!validUser(username) || typeof password !== 'string' || !password || password.length > 1024)
          throw Error('INVALID_ACCOUNT')
        const login = await post(base, 'login', { username, password })
        if (
          login.protocol !== 1 ||
          login.username !== username ||
          typeof login.token !== 'string' ||
          !/^[0-9a-f]{64}$/.test(login.token)
        )
          throw Error('CONNECTION_FAILED')
        next = { id: randomUUID(), origin: base, username, token: login.token }
        const { data } = (await post(
          base,
          'request',
          { assistant: 'main', method: 'GET', url: 'session' },
          next.token,
        )) as { data: SessionInfo }
        if (!data?.authenticated || !data.settings || !data.modelRouteId || typeof data.model !== 'string')
          throw Error('CONNECTION_FAILED')
        const tmp = this.path + '.' + randomUUID()
        try {
          await writeFile(tmp, JSON.stringify(protect(this.key, 'workspace.v1', JSON.stringify(next))), {
            mode: 0o600,
            flag: 'wx',
            flush: true,
          })
          await rename(tmp, this.path)
        } finally {
          await rm(tmp, { force: true })
        }
      }
      this.stopped.abort()
      this.stopped = new AbortController()
      this.saved = next
      this.damaged = false
      if (previous) await post(previous.origin, 'logout', {}, previous.token).catch(() => {})
      return this.status()
    } catch (e) {
      if (next) await post(next.origin, 'logout', {}, next.token).catch(() => {})
      throw e
    } finally {
      this.changing = false
    }
  }
}
