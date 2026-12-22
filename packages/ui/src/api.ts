import type { WorkspaceStatus, Workspace, SessionInfo } from '@aria/contracts'

import { uiHost } from './host'
export { ApiError } from './host'
const host = uiHost()
export const localCore = host.kind === 'desktop'
export let remote: Workspace | null = null
export let damagedWorkspace = false
let initialized = false
export async function initializeWorkspace() {
  if (!localCore || initialized) return
  const status = await api<WorkspaceStatus>('workspace')
  remote = status.remote
  damagedWorkspace = !!status.damaged
  initialized = true
}

export const assistant = new URLSearchParams(location.search).get('assistant') === 'life' ? 'life' : 'main'
export function scoped(url: string) {
  return assistant === 'life' ? url + (url.includes('?') ? '&' : '?') + 'assistant=life' : url
}
export async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await request(url, body === undefined ? 'GET' : 'POST', body)
  return response.status === 204 ? (undefined as T) : response.json()
}

export async function removeConversation(id: string) {
  await request('conversations/' + encodeURIComponent(id), 'DELETE')
}

export async function sendMessage(
  id: string,
  body: import('@aria/contracts').StepOptions & {
    clientMessageId: string
    text: string
    personal?: import('@aria/contracts').PersonalSelection
    reasoningEffort?: import('@aria/contracts').ReasoningEffort
  },
  modelRouteId: string | undefined,
  fileVersion?: number,
) {
  await request('conversations/' + encodeURIComponent(id) + '/messages', 'POST', body, modelRouteId, fileVersion)
}

async function request(
  url: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: unknown,
  modelRouteId?: string,
  fileVersion?: number,
): Promise<Response> {
  return host.request(
    {
      assistant,
      url,
      method,
      body,
      ...(modelRouteId !== undefined && { modelRouteId }),
      ...(fileVersion !== undefined && { fileVersion }),
    },
    remote?.id,
  )
}

export async function session() {
  const current = await api<SessionInfo>('session')
  host.onSession?.(current)
  return current
}

export function message(error: unknown) {
  if (error instanceof DOMException) return '操作已取消或当前设备不支持，请重试。'
  return error instanceof Error && error.message !== 'Failed to fetch'
    ? error.message
    : '服务暂时无法连接，请稍后重试。'
}
