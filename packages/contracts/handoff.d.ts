import type { ReasoningEffort } from './index.js'
import type { ModelChoice } from './providers.js'

export type HandoffEnd = { engine: 'direct' | 'codex'; conversationId: string }
export type HandoffProposal = {
  inline?: true
  from: HandoffEnd
  to: ModelChoice
  strategy: 'summary'
  omit?: string[]
  retarget?: string
}
export type HandoffPreview = {
  revision: string
  recipient: string
  model: string
  text: string
  contextChars: number
  truncated: boolean
  sections: { id: string; label: string }[]
  running: boolean
  stepLimit?: boolean
}
export type HandoffStart = HandoffProposal & { actionId: string; revision: string; confirm: true }
export type HandoffAudit = {
  revision: number
  at: number
  event:
    | 'pending'
    | 'departing'
    | 'unknown'
    | 'ready'
    | 'retargeted'
    | 'accepted'
    | 'bound'
    | 'sent'
    | 'deliveryUnknown'
    | 'failed'
    | 'cancelled'
    | 'removed'
  engine: HandoffEnd['engine']
}
export type HandoffStatus = {
  audit?: HandoffAudit[]
  /** The two engine sessions form a single visible conversation. */
  inline?: true
  handoffId: string
  status: 'pending' | 'departing' | 'departed' | 'failed' | 'cancelled'
  from?: HandoffEnd
  to?: HandoffEnd
  code?: string
  strategy: 'summary'
  contextChars: number
  truncated: boolean
  createdAt: number
  updatedAt: number
  targetRemoved?: boolean
  awaitingMessage?: boolean
  effort?: ReasoningEffort
  delivery?: 'ready' | 'bound' | 'sent' | 'unknown'
}
