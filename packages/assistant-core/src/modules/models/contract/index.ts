import type { ModelAttempt, LocalModelNotice, LocalModelChunk } from '@aria/contracts'

// 模型调用、摘要和只读请求记录使用独立令牌。
// 事务类别：summarize 禁止在事务内。

export const SUMMARY_MODEL = Symbol('models.summary')

export type ModelTool = Readonly<{ id: string; version: string; description: string; inputSchema: object }>
export type ToolPair = Readonly<{
  role: 'tool'
  batchId?: string
  toolId: string
  providerCallId: string
  params: Record<string, unknown>
  content: string
}>
export type ChatMessage = Readonly<{ role: 'system' | 'user' | 'assistant'; content: string }> | ToolPair

/** 每次模型请求的输入清单，见模块契约 §3.3。只记引用与哈希，不含拼装后的正文。 */
export type ContextManifest = Readonly<{
  purpose: 'intent' | 'decision' | 'selection' | 'compact'
  templateVersion: string
  throughMessageSeq: number
  messageSeqs: readonly number[]
  summaryRevision?: number
  taskRevision?: number
  factsHash: string
  skill?: Readonly<{ id: string; version: string }>
  toolVersions: readonly string[]
  resultRefs: readonly Readonly<{ callId: string; attempt: number }>[]
  runtime: Readonly<Record<string, string>>
  contentHash: string
}>

export type ModelRef = Readonly<{
  userId: string
  assistantId: string
  conversationId: string
  profileId: string
}>

export type SummarizeInput = Readonly<{
  signal?: AbortSignal
  ref: ModelRef
  messages: readonly ChatMessage[]
  maxOutputTokens: number
  manifest: ContextManifest
}>

export type SummarizeResult =
  | Readonly<{ ok: true; text: string; outputTokens: number }>
  | Readonly<{
      ok: false
      code:
        | 'TIMEOUT'
        | 'MODEL_NETWORK'
        | 'UNAVAILABLE'
        | 'RATE_LIMITED'
        | 'AUTH_FAILED'
        | 'CONTEXT_TOO_LONG'
        | 'INVALID_RESPONSE'
    }>

/** 不带工具的摘要请求，避免压缩再次触发上下文组装。 */
export interface SummaryModel {
  summarize(input: SummarizeInput): Promise<SummarizeResult>
}

export const MODEL_PORT = Symbol('models.port')
export const MODEL_REQUEST_LOG = Symbol('models.request-log')

export type ModelInput = SummarizeInput & {
  answerOnly?: boolean
  projectReceipt?: boolean
  reasoningEffort?: import('@aria/contracts').ReasoningEffort
  onPreview?: (text: string) => void
  tools: readonly ModelTool[]
  taskId: string
  stepId: string
  signal: AbortSignal
}
export type Intent = { kind: 'intent'; keywords: string[]; relation: 'new' | 'continue' | 'cancel' }
export type ToolProposal = { toolId: string; providerCallId: string; params: Record<string, unknown> }
export type Proposal = ToolProposal & { kind: 'call'; parallel?: ToolProposal[]; requestId?: string }
export type Decision =
  | { kind: 'ask'; text: string; options?: string[]; requestId?: string }
  | { kind: 'finish'; text: string; requestId?: string }
  | Proposal
export type FileSelectionInput = Pick<ModelInput, 'reasoningEffort' | 'ref' | 'signal' | 'taskId' | 'stepId'> & {
  query: string
  directories?: readonly string[]
  seq: number
  search: { callId: string; attempt: number }
  files: readonly (import('@aria/contracts').FileCandidate & { index: number })[]
  read: readonly { callId: string; attempt: number; path: string; text: string; line?: number }[]
}
export interface ModelPort {
  taskUsage(
    owner: Pick<ConversationScope, 'userId' | 'assistantId'>,
    tasks: readonly { conversationId: string; taskId: string }[],
  ): Promise<Map<string, { used: number; unknown: number; elapsed: number }>>
  selectFiles(input: FileSelectionInput): Promise<number[]>
  removeConversation(scope: Omit<ModelRef, 'profileId'>): Promise<void>
  profile(scope: Omit<ModelRef, 'profileId'>): {
    recipient: string
    profileId: string
    profileRevision: number
    reasoning?: import('@aria/contracts').ReasoningCapabilities
    reasoningEffort?: import('@aria/contracts').ReasoningEffort
    contextWindow: number
    maxOutputTokens: number
  }
  interpret(input: ModelInput): Promise<Intent>
  decide(input: ModelInput): Promise<Decision>
}
export interface ModelRequestLog {
  search(scope: Omit<ModelRef, 'profileId'>): Promise<readonly ModelAttempt[]>
  detail(scope: Omit<ModelRef, 'profileId'>, requestId: string): Promise<import('@aria/contracts').ModelTraceDetail>
}

export const MODEL_PROBE = Symbol('models.probe')
export interface ModelProbe {
  test(target: 'main' | 'compact', assistantId: string): Promise<{ ok: true } | { ok: false; code: string }>
}

import type { ConversationModel, ConversationModelChange, ModelPanel, ModelChange, Principal } from '@aria/contracts'
export const LOCAL_MODELS = Symbol('models.local')
type ConversationScope = Omit<ModelRef, 'profileId'>
export interface LocalModels {
  subscribe(scope: ConversationScope, notify: (notice: LocalModelNotice) => void): () => void
  claim(
    scope: ConversationScope,
    requestId: string,
    routeId: string,
    timeoutSeconds?: unknown,
  ): { ticket: string; body: Record<string, unknown> } | null
  deliver(scope: ConversationScope, requestId: string, chunk: LocalModelChunk): void
}
export const MODEL_SETTINGS = Symbol('models.settings')
export interface ModelSettings {
  select(
    principal: Principal,
    action: ConversationModelChange,
    conversationId?: string,
  ): Promise<{ conversationId: string; conversationModel: ConversationModel }>
  list(principal: Principal): Promise<ModelPanel>
  change(principal: Principal, action: ModelChange): Promise<ModelPanel>
  probe(principal: Principal, id: string, revision: number): ReturnType<ModelProbe['test']>
}
export type ModelSettingsEvent =
  'model.saved' | 'model.deleted' | 'model.default' | 'model.assistant' | 'model.conversation'
export interface ModelSettingsAudit {
  security(
    userId: string,
    event: ModelSettingsEvent,
    revision: number,
    assistantId?: string,
    reference?: string,
  ): Promise<void>
  modelHistory(userId: string): Promise<ModelPanel['history']>
}
