import type { Scope } from '../../../platform/scope.js'
import type { ChatMessage, ContextManifest } from '../../models/contract/index.js'

export type { ChatMessage, ContextManifest }

// Context 公开契约。Context 不读写任务表，任务事实由 Agent 映射后传入。
// 事务类别：prepare、compact 禁止在事务内（可能请求压缩模型）；invalidate 独立提交。

export const CONTEXT_MANAGER = Symbol('context.manager')

export type ModelBudget = Readonly<{
  profileId: string
  profileRevision: number
  contextWindow: number
  maxOutputTokens: number
}>

export type FactView = Readonly<{ value: string | number | boolean; sourceSeq?: number }>

export type TaskView = Readonly<{
  taskId: string
  revision: number
  goal: string
  facts: Readonly<Record<string, FactView>>
  calendarOrigin?: string
  pendingQuestion?: string
}>

export type ToolView = Readonly<{ id: string; version: string; description: string; inputSchema: object }>
export type ResultView = Readonly<{
  fileExcerpt?: boolean
  selected?: { line?: number }
  callId: string
  attempt: number
  content: string
  toolId: string
  params: Record<string, unknown>
  batchId?: string
  providerCallId: string
}>

export type PrepareContext = Readonly<{
  reference?: string
  /** Untrusted material from a user-confirmed handoff, only for the bound user turn. */
  handoff?: string
  replyInstruction?: string
  scope: Scope
  purpose: 'intent' | 'decision'
  onCompactStart?: () => Promise<void>
  skipCompact?: boolean
  signal?: AbortSignal
  /** 本轮输入的上限，含该序号。 */
  throughMessageSeq: number
  budget: ModelBudget
  task?: TaskView
  codex?: readonly { name: string; description: string }[]
  skill?: Readonly<{ id: string; version: string; instructions: string }>
  tools: readonly ToolView[]
  results: readonly ResultView[]
  runtime: Readonly<{ now: string; timeZone: string }>
}>

export type CompactionReport = Readonly<{
  status: 'completed' | 'failed' | 'skipped'
  reason?: string
  coveredThroughSeq?: number
  summaryRevision?: number
  beforeTokens: number
  afterTokens: number
}>

export type PrepareResult =
  | Readonly<{
      ok: true
      messages: readonly ChatMessage[]
      excerpted?: boolean
      inputTokens: number
      inputBudget: number
      summaryRevision: number | null
      policyRevision: number
      manifest: ContextManifest
      /** 本次是否触发了压缩。Agent 据此写入时间线事件。 */
      compaction: CompactionReport | null
    }>
  | Readonly<{
      ok: false
      code: 'ACCESS_DENIED' | 'BUDGET_EXCEEDED' | 'NOT_FOUND'
      compaction?: CompactionReport
    }>

export type CompactRequest = Readonly<{
  /** 确定存在可压缩轮次后才通知调用方。 */
  onCompactStart?: () => Promise<void>
  urgent?: boolean
  signal?: AbortSignal
  scope: Scope
  throughMessageSeq: number
  budget: ModelBudget
}>

export interface ContextManager {
  removeConversation(scope: Scope): Promise<void>
  prepare(input: PrepareContext): Promise<PrepareResult>
  /** 手动压缩（`/compact`）。 */
  compact(input: CompactRequest): Promise<CompactionReport>
  /** 作废会话的全部摘要，例如删除消息或更换模型接收方之后。 */
  invalidate(scope: Scope, reason: string): Promise<void>
}
