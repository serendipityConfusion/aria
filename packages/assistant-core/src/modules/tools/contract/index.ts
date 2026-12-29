import type { Scope } from '../../../platform/scope.js'
export type PluginRunner = (
  implementation: import('../../plugins/contract/index.js').LocalImplementation,
  params: Record<string, unknown>,
  signal: AbortSignal,
  files?: Readonly<Record<string, string>>,
) => Promise<Record<string, unknown>>
export const TOOL_EXECUTION = Symbol('tools.execution')
export type SessionModelTool = Readonly<{ id: string; version: string; description: string; inputSchema: object }>
export type ToolContext = Readonly<{
  scope: Scope
  taskId: string
  revision: number
  seq: number
  epoch: number
  stepId: string
  skillId: string
  version: string
}>
export type ProposedRead = ToolContext & {
  binding?: string
  slot?: number
  toolId: string
  params: Record<string, unknown>
  providerCallId: string
}
export type ToolNotice = {
  type: 'tool.denied' | 'tool.call' | 'tool.attempt' | 'tool.retry' | 'tool.result'
  data: Record<string, unknown>
}
export type ToolUpdate = {
  countAnswer?: string
  search?: { callId: string; auto: boolean; select: boolean; policyRevision: number }
  approvedRevision?: number
  permission?: import('@aria/contracts').PermissionCard
  stepId: string
  taskId: string
  notices: ToolNotice[]
  final?: string
}
export type Ticket = { device: boolean; callId: string; attempt: number; dispatchedAt: number; searchSeq?: number }
export type Receipt = {
  code: string
  data?: Record<string, unknown>
  retryAfterMs?: number
  phase?: 'dispatch' | 'execution'
}
export type NextRead = ToolUpdate & { offline?: boolean; tickets?: Ticket[]; wait?: number }
export type PriorRead = {
  batchId?: string
  sessionFile?: boolean
  fileExcerpt?: boolean
  selected?: { line?: number }
  callId: string
  attempt: number
  toolId: string
  providerCallId: string
  params: Record<string, unknown>
  content: string
}
export interface ToolExecutor {
  execute(scope: Scope, ticket: Ticket, signal: AbortSignal, onAccepted: () => Promise<void>): Promise<Receipt>
}
export interface ToolExecution extends ToolExecutor {
  eligible(scope: Scope, skill: import('../../plugins/contract/index.js').LoadedSkill): Promise<boolean>
  fileReceipts(scope: Scope): Promise<import('@aria/contracts').FileReceipt[]>
  writePreview(
    scope: Scope,
    card: import('@aria/contracts').PermissionCard,
  ): Promise<import('@aria/contracts').PermissionCard>
  sessionFiles(scope: Scope, query: string): Promise<readonly SessionModelTool[]>
  directSkill(query: string, scoped?: boolean): string | undefined
  detail(scope: Scope, callId: string): Promise<import('@aria/contracts').ToolCallDetail>
  review(
    scope: Scope,
    card: import('@aria/contracts').PermissionCard,
    choice: import('@aria/contracts').PermissionChoice,
    revision: number,
    inherited?: boolean,
  ): Promise<ToolUpdate>
  resumeDevice(scope: Scope, taskId: string, revision: number): Promise<void>
  redact(scope: Scope, taskId: string): Promise<void>
  acknowledge(ticket: Ticket): void
  available(
    ctx: ToolContext,
    query: string,
    hasResults: boolean,
    sessionFiles?: boolean,
    expectedBinding?: string,
  ): Promise<{
    /** Host-only bindings for read tools. Never part of the model schema. */
    readRoots: ReadonlyMap<string, string>
    schemas: Record<string, Record<string, unknown>>
    ids: string[]
    notices: ToolNotice[]
    search?: ToolUpdate
  }>
  selection(
    ctx: ToolContext,
    callId: string,
    expectedPolicy: number,
  ): Promise<{
    attempt: number
    files: (import('@aria/contracts').FileCandidate & { index: number })[]
    read: { callId: string; attempt: number; path: string; text: string; line?: number }[]
  }>
  candidates(scope: Scope, taskId: string, callId: string): Promise<import('@aria/contracts').FileChoices | null>
  choose(
    scope: Scope,
    taskId: string,
    callId: string,
    index: number,
    revision: number,
    stepId: string,
    expectedPolicy?: number,
  ): Promise<ToolUpdate>
  blockOnAuditFailure(scope: Scope): Promise<ToolUpdate | null>
  plan(
    input: ProposedRead,
    query: string,
    origin: 'skill' | 'session' | 'unavailable',
    readRoot?: string,
  ): Promise<ToolUpdate>
  next(scope: Scope, epoch: number, stop?: boolean): Promise<NextRead | null>
  recordBatch(
    scope: Scope,
    results: { ticket: Ticket; outcome: Receipt }[],
    epoch: number,
    query?: string,
  ): Promise<ToolUpdate | null>
  results(ctx: ToolContext): Promise<PriorRead[]>
}

import type { WriteCard, WriteAction, PermissionAction, PermissionCard, ToolCallDetail } from '@aria/contracts'
export type CalendarJob = {
  recovered: boolean
  callId: string
  mode: 'probe' | 'create' | 'lookup'
  run(signal: AbortSignal): Promise<import('../../devices/contract/index.js').CalendarResult>
}
export type CalendarUpdate = {
  callId: string
  stepId: string
  taskId: string
  tool: string
  phase: import('../../tasks/contract/index.js').CalendarPhase
  code?: string
  answer?: string
  manual?: boolean
  reconciled?: boolean
}
export interface CalendarTools {
  replay(scope: Scope, callId: string): Promise<void>
  blockOnAuditFailure(scope: Scope): Promise<CalendarUpdate | null>
  plan(input: ProposedRead, reminder?: number): Promise<ToolUpdate>
  review(scope: Scope, card: PermissionCard, choice: PermissionAction['choice'], revision: number): Promise<ToolUpdate>
  card(scope: Scope): Promise<WriteCard | null>
  detail(scope: Scope, callId: string): Promise<ToolCallDetail | null>
  cancel(scope: Scope, reason: string): Promise<CalendarUpdate | null>
  act(
    scope: Scope,
    action: WriteAction,
    taskId: string | null,
    revision: number,
  ): Promise<CalendarUpdate | 'duplicate' | 'stale' | 'lookup'>
  claim(scope: Scope, taskId: string, revision: number): Promise<CalendarJob | CalendarUpdate | null>
  settle(
    scope: Scope,
    job: CalendarJob,
    result: Awaited<ReturnType<CalendarJob['run']>>,
  ): Promise<CalendarUpdate | null>
  outstanding(kind: 'confirmation' | 'reconciliation'): Promise<Scope[]>
  expired(scope: Scope): Promise<boolean>
}
