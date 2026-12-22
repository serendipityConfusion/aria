import type { Scope } from '../../../platform/scope.js'

// Conversations 公开契约。其他模块只能导入本文件。
// 事务类别：create、append、record 参与事务；read、snapshot、events 只读。
// 临时事件（流式文本、工具进度）不入库，由 Channels 推送，不经过本契约。

export const HISTORY_READER = Symbol('conversations.history-reader')
export const CONVERSATION_LOG = Symbol('conversations.log')

export type MessageRole = 'user' | 'assistant'

export type HistoryMessage = Readonly<{
  /** 会话内递增的消息序号，与时间线事件序号无关。 */
  seq: number
  role: MessageRole
  content: string
}>

export type ReadHistory = Readonly<{
  scope: Scope
  /** 只返回序号大于该值的消息，省略时从头读。 */
  afterSeq?: number
  /** 本次读取的上限，含该序号。 */
  throughSeq: number
}>

export type HistoryResult =
  | Readonly<{
      ok: true
      messages: readonly HistoryMessage[]
      /** 删除或订正历史时递增，Context 据此判断摘要能否继续使用。 */
      historyRevision: number
    }>
  | Readonly<{ ok: false; code: 'NOT_FOUND' }>

export interface HistoryReader {
  read(input: ReadHistory): Promise<HistoryResult>
}

export const EVENT_TYPES = [
  'message.created',
  'model.changed',
  'turn.started',
  'turn.ended',
  'step.started',
  'step.completed',
  'step.failed',
  'task.waiting_input',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'compact.started',
  'compact.completed',
  'compact.failed',
  'command.executed',
  'device.waiting',
  'device.accepted',
  'write.prepared',
  'write.confirmed',
  'write.reconciling',
  'write.invalidated',
  'write.reconciled',
  'permission.requested',
  'permission.decided',
  'permission.cancelled',
  'permission.replayed',
  'permission.rejected',
  'tool.denied',
  'tool.call',
  'tool.attempt',
  'tool.retry',
  'tool.result',
] as const
export type EventType = (typeof EVENT_TYPES)[number]

/** 持久事件：写入会话并分配递增序号，刷新和重连时可补发。data 必须已脱敏。 */
export type TimelineEvent = Readonly<{
  seq: number
  type: EventType
  taskId?: string
  stepId?: string
  time: string
  data: Readonly<Record<string, unknown>>
}>

export type AppendMessage = Readonly<{
  scope: Scope
  /** 同一会话内去重。用户消息用客户端生成的 ID，助手消息由服务端生成。 */
  clientMessageId: string
  role: MessageRole
  content: string
}>

export type RecordEvent = Readonly<{
  scope: Scope
  type: EventType
  taskId?: string
  stepId?: string
  data: Readonly<Record<string, unknown>>
}>

export type CreateResult =
  Readonly<{ ok: true; created: boolean }> | Readonly<{ ok: false; code: 'SCOPE_CONFLICT' | 'INVALID_SCOPE' }>

export type AppendResult =
  | Readonly<{ ok: true; seq: number; duplicate: boolean }>
  | Readonly<{ ok: false; code: 'NOT_FOUND' | 'INVALID_MESSAGE' | 'ID_REUSED' }>

export type RecordResult =
  Readonly<{ ok: true; seq: number }> | Readonly<{ ok: false; code: 'NOT_FOUND' | 'INVALID_EVENT' }>

/** CURSOR_INVALID：游标超过最后序号，客户端应重新获取快照。 */
export type EventsResult =
  | Readonly<{ ok: true; events: readonly TimelineEvent[]; lastSeq: number }>
  | Readonly<{ ok: false; code: 'NOT_FOUND' | 'CURSOR_INVALID' }>

export type ConversationSnapshot = Readonly<{
  messages: readonly (HistoryMessage & Readonly<{ time: string }>)[]
  lastEventSeq: number
  historyRevision: number
}>

export interface ConversationLog {
  list(owner: Pick<Scope, 'userId' | 'assistantId'>): Promise<ConversationList>
  organize(scope: Scope, change: import('@aria/contracts/history').HistoryChange): Promise<void>
  remove(scope: Scope): Promise<void>
  create(scope: Scope): Promise<CreateResult>
  append(input: AppendMessage): Promise<AppendResult>
  record(input: RecordEvent): Promise<RecordResult>
  snapshot(scope: Scope): Promise<ConversationSnapshot | null>
  events(scope: Scope, afterSeq: number, limit?: number): Promise<EventsResult>
}

export type ConversationList = import('@aria/contracts').ConversationItem[]
