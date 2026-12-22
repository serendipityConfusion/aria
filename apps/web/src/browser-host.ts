import { browserDirect } from './direct'
import type { SessionInfo, WorkspaceRequest } from '@aria/contracts'
import { ApiError, installHost } from '@aria/ui/host'

let current: SessionInfo | undefined

async function request(input: WorkspaceRequest, allowRefresh = true): Promise<Response> {
  const { url, assistant, method, body, modelRouteId, fileVersion } = input
  const previous = current
  const headers = new Headers()
  if (method !== 'GET') headers.set('X-CSRF-Token', previous?.csrf ?? '')
  if (fileVersion) headers.set('X-Aria-Directory', String(fileVersion))
  if (modelRouteId) headers.set('X-Aria-Model', modelRouteId)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(
    '/api/' + (assistant === 'life' ? url + (url.includes('?') ? '&' : '?') + 'assistant=life' : url),
    { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
  )
  if (response.ok) return response
  const error = await response.json().catch(() => ({}))
  // 仅在服务端明确拒绝且尚未调用业务方法时刷新一次。网络错误不重发。
  if (allowRefresh && response.status === 403 && error.code === 'LOCAL_CSRF_STALE' && previous?.authMode === 'local') {
    const fresh: SessionInfo = await (await request({ assistant, method: 'GET', url: 'session' }, false)).json()
    if (
      fresh.authMode === 'local' &&
      fresh.settings?.configurationId === previous.settings?.configurationId &&
      fresh.profile === previous.profile &&
      fresh.model === previous.model &&
      fresh.csrf !== previous.csrf
    ) {
      current = fresh
      return request(input, false)
    }
  }
  throw new ApiError(error.code ?? 'REQUEST_ERROR')
}

installHost({
  kind: 'browser',
  direct: browserDirect,
  events: (url) => new EventSource('/api/' + url),
  request: (input) => request(input),
  onSession(session) {
    current = session
  },
})
