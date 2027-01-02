// Tasks 公开契约。其他模块只能导入本文件，不能导入 internal/。
// 事务类别：apply 参与事务；current、get 只读。

import type { Scope } from '../../../platform/scope.js'

export type { Scope }
export const TASK_MANAGER = Symbol('tasks.manager')

// 对话任务的基础状态。授权、设备、确认和回执状态由 Agent 从各模块记录投影到 Web。
export type TaskStatus = 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled'
export const TERMINAL_STATUSES: readonly TaskStatus[] = ['completed', 'failed', 'cancelled']

export type FactType = 'string' | 'integer' | 'number' | 'boolean' | 'date' | 'datetime' | 'duration' | 'enum'
export type DurationUnit = 'second' | 'minute' | 'hour' | 'day'

/** 与清单 Schema 的 facts 一致，由 Plugins 加载技能时提供。 */
export type FactSpec = Readonly<{
  id: string
  type: FactType
  description: string
  required?: boolean
  unit?: DurationUnit
  values?: readonly string[]
  minimum?: number
  maximum?: number
  maxLength?: number
  relativeTime?: boolean
}>

export type FactValue = string | number | boolean

/** 每条事实必须有来源：用户消息、工具回执或用户在卡片上的修改。 */
export type FactSource = Readonly<
  { kind: 'message'; messageSeq: number } | { kind: 'receipt'; callId: string } | { kind: 'card'; actionId: string }
>

export type Fact = Readonly<{ value: FactValue; source: FactSource; originalText?: string; revision: number }>
export type FactInput = Readonly<{ field: string; value: FactValue; source: FactSource; originalText?: string }>

export type SkillRef = Readonly<{ id: string; version: string; facts?: readonly FactSpec[] }>

/** unselected：尚未检索；skill：已加载技能；general：未命中，通用模型模式。 */
export type TaskMode = 'unselected' | 'skill' | 'general'

export type TaskOutcome = Readonly<
  { kind: 'answer'; messageSeq: number } | { kind: 'failure'; code: string } | { kind: 'cancelled' }
>

export type TaskSnapshot = Readonly<{
  taskId: string
  scope: Scope
  revision: number
  status: TaskStatus
  goal: string
  originMessageSeq: number
  mode: TaskMode
  skill: Readonly<{ id: string; version: string }> | null
  facts: Readonly<Record<string, Fact>>
  /** 技能声明为必填、但还没有值的事实 ID。未声明 facts 时恒为空。 */
  missingFacts: readonly string[]
  pendingQuestion: Readonly<{ text: string; fields: readonly string[]; options?: readonly string[] }> | null
  outcome: TaskOutcome | null
}>

type Base = Readonly<{ actionId: string; scope: Scope }>
type OnTask = Base & Readonly<{ taskId: string; expectedRevision: number }>

/** 只接受明确的业务动作，没有通用的 setStatus 或字段覆盖。 */
export type TaskAction =
  | (Base & Readonly<{ kind: 'start'; goal: string; messageSeq: number }>)
  | (OnTask & Readonly<{ kind: 'select_skill'; skill: SkillRef | null }>)
  | (OnTask & Readonly<{ kind: 'supply_facts'; facts: readonly FactInput[] }>)
  | (OnTask & Readonly<{ kind: 'ask'; question: string; fields: readonly string[]; options?: readonly string[] }>)
  | (OnTask & Readonly<{ kind: 'resume' }>)
  | (OnTask & Readonly<{ kind: 'complete'; answerMessageSeq: number }>)
  | (OnTask & Readonly<{ kind: 'fail'; code: string }>)
  | (OnTask & Readonly<{ kind: 'cancel' }>)

export type TaskErrorCode =
  | 'NOT_FOUND'
  | 'STALE_REVISION'
  | 'INVALID_TRANSITION'
  | 'ACTIVE_TASK_EXISTS'
  | 'INVALID_FACT'
  | 'INVALID_ACTION'
  | 'ACTION_REUSED'

export type ApplyResult =
  | Readonly<{ ok: true; snapshot: TaskSnapshot; replayed: boolean }>
  | Readonly<{ ok: false; code: TaskErrorCode; detail?: string; snapshot?: TaskSnapshot }>

export interface TaskManager {
  attention(owner: Pick<Scope, 'userId' | 'assistantId'>): Promise<{ id: string; status: TaskStatus; phase: string | null }[]>
  removeConversation(scope: Scope): Promise<void>
  /** 参与事务。成功时修订号加 1；相同 actionId 重放返回原结果。 */
  apply(action: TaskAction): Promise<ApplyResult>
  /** 只读。会话当前未结束的任务，没有时返回 null。 */
  current(scope: Scope): Promise<TaskSnapshot | null>
  /** 只读。按作用域校验归属，不属于该作用域时返回 null。 */
  get(scope: Scope, taskId: string): Promise<TaskSnapshot | null>
}

export type ReadPolicy = { dispatchTimeoutMs: number; executionTimeoutMs: number; maxRetries: number }
export type ReadSpec = Readonly<{
  binding?: string
  slot?: number
  toolVersion?: string
  localTool?: 'script' | 'codex' | 'https' | 'shell' | 'extension'
  parameterCount?: number
  shellMode?: import('../../../platform/project.js').ShellPolicy['mode']
  shellLabel?: string
  managedShell?: boolean
  shellScope?: number
  isolatedExtension?: boolean
  endpoint?: string
  writePlan?: { sealed: string; bytes: number; expiresAt: number }
  sessionFile?: { id: string; scopeVersion?: number; args: Record<string, string | number> }
  selected?: { line?: number }
  scope: Scope
  taskId: string
  revision: number
  stepId: string
  seq: number
  epoch: number
  callId: string
  toolId: string
  version: string
  skillId: string
  providerCallId: string
  params: Record<string, unknown>
  policyRevision: number
  recipient: string
}>
export type ReadCall = ReadSpec & {
  attempt: number
  policy: ReadPolicy
  state: 'ready' | 'running' | 'done'
  due: number
}
export type ReadOutcome = {
  code: string
  data?: Record<string, unknown>
  retryAfterMs?: number
  phase?: 'dispatch' | 'execution'
}
export type ReadResult = ReadSpec & { attempt: number; data: Record<string, unknown> }
export type ReadDetail = {
  spec: ReadSpec
  policy: ReadPolicy
  state: ReadCall['state']
  code: string | null
  result: Record<string, unknown> | null
  attempts: import('@aria/contracts').ToolAttempt[]
}
export interface ReadLedger {
  fileReceipts(scope: Scope): Promise<import('@aria/contracts').FileReceipt[]>
  redact(scope: Scope, taskId: string): Promise<void>
  detail(scope: Scope, callId: string): Promise<ReadDetail | null>
  register(input: ReadSpec): Promise<ReadCall>
  pending(scope: Scope, callId?: string): Promise<ReadCall | null>
  pendingAll(scope: Scope): Promise<ReadCall[]>
  advance(call: ReadCall, revision: number, policyRevision: number): Promise<void>
  claim(call: ReadCall): Promise<ReadCall>
  settle(call: ReadCall, outcome: ReadOutcome): Promise<{ delay: number | null }>
  results(scope: Scope, taskId: string, seq: number): Promise<ReadResult[]>
}

// 日历操作由 Tasks 持久化。版本和范围均从当前任务取得，业务内容只在授权后交给执行器。
export type CalendarPhase =
  | 'permission'
  | 'preparing'
  | 'prepared'
  | 'confirmed'
  | 'dispatching'
  | 'reconciling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
export type CalendarCall = {
  scope: Scope
  taskId: string
  stepId: string
  callId: string
  revision: number
  policyRevision: number
  tool: 'calendar.create' | 'calendar.free_busy'
  version: '1.0.0'
  skillId?: string
  skillVersion?: string
  deviceId: string
  device: string
  calendarId: string
  calendar: string
  params: { start: number; end: number; until: number; title?: string; reminder?: number }
  phase: CalendarPhase
  expiresAt: number
  deadline: number
  createdAt: number
  sentAt: number
  finishedAt: number
  permissionsEnabled: boolean
  grantId?: string
  confirmationRef?: string
  receiptId?: string
  code?: string
}
export type CalendarAudit =
  | 'write.prepared'
  | 'write.confirmed'
  | 'write.denied'
  | 'write.invalidated'
  | 'write.dispatching'
  | 'write.succeeded'
  | 'write.failed'
  | 'write.unknown'
  | 'write.reconciled'
  | 'write.duplicate'
  | 'write.checked'
  | 'write.lookup'
  | 'tool.allowed'
  | 'tool.denied'
  | 'tool.dispatched'
  | 'tool.succeeded'
  | 'tool.failed'
  | 'tool.cancelled'
export interface CalendarLedger {
  get(scope: Scope, callId?: string): Promise<CalendarCall | null>
  outstanding(kind: 'confirmation' | 'reconciliation'): Promise<Scope[]>
  insert(call: CalendarCall): Promise<void>
  move(
    call: CalendarCall,
    changes: Partial<
      Pick<
        CalendarCall,
        | 'phase'
        | 'policyRevision'
        | 'revision'
        | 'params'
        | 'expiresAt'
        | 'deadline'
        | 'sentAt'
        | 'finishedAt'
        | 'receiptId'
        | 'code'
        | 'confirmationRef'
        | 'grantId'
      >
    >,
    event: CalendarAudit,
    reason: string,
  ): Promise<CalendarCall>
  audit(call: CalendarCall, event: CalendarAudit, reason: string): Promise<void>
}
