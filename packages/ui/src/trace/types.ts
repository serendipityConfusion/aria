import type { AuditItem, CodexEntry, ModelAttempt, TimelineEvent } from '@aria/contracts'
import type { ReactNode } from 'react'

export type TraceKind =
  | 'user'
  | 'answer'
  | 'reasoning'
  | 'native'
  | 'network'
  | 'model'
  | 'tool'
  | 'permission'
  | 'task'
  | 'step'
  | 'compact'
  | 'handoff'
  | 'notice'
  | 'switch'
  | 'file'
  | 'command'
export type TraceState =
  | 'running'
  | 'pending'
  | 'retrying'
  | 'waiting'
  | 'unknown'
  | 'failed'
  | 'denied'
  | 'cancelled'
  | 'succeeded'
  | 'interrupted'
  | 'info'
export interface TraceEvent {
  segment?: string
  id: string
  turn: string // String(user message.seq) or Codex user entry.id. '' for unattributed
  kind: TraceKind
  state: TraceState
  title: string // concise human verb or event label
  subject: string // safe target/file/model name etc, empty when unknown
  status: string // localized status
  summary?: string | undefined
  isTool: boolean // counts as a tool step (including commands, file edits)
  issue: boolean // includes recovered retry
  start?: number | undefined // epoch ms
  duration?: number | undefined // ms
  refs?: string[] | undefined // upstream trace event ids
  toolId?: string | undefined
  callId?: string | undefined
  code?: string | undefined
  retries?: number | undefined
  model?: ModelAttempt | undefined
  message?: { text: string; seq?: number; model?: string }
  events?: TimelineEvent[] | undefined
  audit?: AuditItem[] | undefined
  entry?: CodexEntry | undefined
  command?: import('@aria/contracts').ProjectCommand
  handoffAudit?: import('@aria/contracts').HandoffAudit[]
  turnTiming?: CodexEntry['timing']
}

export interface TraceViewProps {
  conversationId: string
  active: boolean
  events: TraceEvent[]
  turns: Map<string, string> // turn -> title
  focus: { id: string } | null // select only on object change
  onReturn: (event: TraceEvent) => void
  renderPending: (event: TraceEvent) => ReactNode
  renderDetail: (event: TraceEvent, tab: '概览' | '参数' | '结果' | '计时') => ReactNode
}
