import { assistant, damagedWorkspace, localCore, remote } from '../api'
import { modelStore } from '../model-preferences'

export function modelPreferences() {
  // Web and local Mac workspaces have one owner. A remote account has its own workspace.
  return modelStore({
    host: localCore ? 'mac' : 'web',
    user: remote?.username ?? 'owner',
    workspace: remote ? JSON.stringify([remote.origin, remote.id]) : '',
    assistant,
  })
}
export function agentFromUrl() {
  if (!localCore || remote || damagedWorkspace) return ''
  const id = new URLSearchParams(location.search).get('agent') ?? ''
  return /^[a-f0-9-]{36}$/.test(id) ? id : ''
}
export function fromUrl() {
  if (agentFromUrl()) return ''
  return new URLSearchParams(location.search).get('chat') ?? ''
}
