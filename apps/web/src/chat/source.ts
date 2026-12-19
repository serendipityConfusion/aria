import { assistant, damagedWorkspace, localCore, remote } from '../api'

export type ChatSource = 'local' | 'aria' | 'direct'
const sourceKey = 'aria.chat.source.' + assistant
export function preferredSource(): ChatSource {
  try {
    const source = localStorage.getItem(sourceKey)
    if (source === 'aria' || source === 'direct') return source
  } catch {}
  return 'local'
}
export function agentFromUrl() {
  if (!localCore || remote || damagedWorkspace) return ''
  const id = new URLSearchParams(location.search).get('agent') ?? ''
  return id === 'new' || /^[a-f0-9-]{36}$/.test(id) ? id : ''
}
export function fromUrl() {
  if (agentFromUrl()) return ''
  return new URLSearchParams(location.search).get('chat') ?? ''
}
