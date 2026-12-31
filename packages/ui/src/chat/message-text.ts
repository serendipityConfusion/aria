import type { ChatSnapshot, CodexSnapshot } from '@aria/contracts'
import { inChat } from '../trace/codex-chat'
export type Transcript =
  Pick<ChatSnapshot, 'messages' | 'handoffs'> | Pick<CodexSnapshot, 'entries' | 'handoffs' | 'truncated'>
type Row = { id: string; text: string }
export function rows(view: Transcript, prefix = ''): Row[] {
  return 'entries' in view
    ? view.entries.filter((e) => inChat(e) && e.kind !== 'notice').map((e) => ({ id: prefix + e.id, text: e.text }))
    : view.messages.map((m) => ({ id: prefix + m.seq, text: m.content }))
}

export function literal(query: string) {
  // Search literal text without changing UTF-16 offsets through case conversion.
  return query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null
}
