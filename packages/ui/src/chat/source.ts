import type { HandoffEnd } from '@aria/contracts'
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
// Keep the public link anchored to the first segment. Only engine-specific
// requests need the latest ID. A fresh bookmark resolves through handoff links.
const activeSegments = new Map<string, HandoffEnd>()
function anchor() {
  const params = new URLSearchParams(location.search)
  return params.get('agent') || params.get('chat') || ''
}
export function continueConversation(end: HandoffEnd, root?: HandoffEnd) {
  const url = new URL(location.href)
  if (root) {
    url.searchParams.delete('agent')
    url.searchParams.delete('chat')
    url.searchParams.set(root.engine === 'codex' ? 'agent' : 'chat', root.conversationId)
    if (url.href !== location.href) history.replaceState(history.state, '', url)
  }
  if (anchor()) activeSegments.set(anchor(), end)
}
function segment(): HandoffEnd | undefined {
  if (localCore && !remote && !damagedWorkspace) return activeSegments.get(anchor())
}

export function agentFromUrl() {
  if (!localCore || remote || damagedWorkspace) return ''
  const end = segment()
  if (end) return end.engine === 'codex' ? end.conversationId : ''
  const id = new URLSearchParams(location.search).get('agent') ?? ''
  return /^[a-f0-9-]{36}$/.test(id) ? id : ''
}
export function fromUrl() {
  const end = segment()
  if (end) return end.engine === 'direct' ? end.conversationId : ''
  if (agentFromUrl()) return ''
  return new URLSearchParams(location.search).get('chat') ?? ''
}
