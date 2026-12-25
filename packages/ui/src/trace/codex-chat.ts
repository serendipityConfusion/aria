import type { CodexEntry } from '@aria/contracts'

export function inChat(e: CodexEntry) {
  return (
    !e.agent &&
    !e.networkRetries &&
    (e.kind === 'user' || e.kind === 'answer' || e.kind === 'notice' || (e.kind === 'plan' && e.title === '建议方案'))
  )
}

export function blockedPermission(e: CodexEntry) {
  return e.kind === 'tool' && e.status === 'blocked' && e.id.startsWith('aria:')
}
