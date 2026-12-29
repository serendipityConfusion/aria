import type { AuditItem } from '@aria/contracts'
import type { Scope } from '../../../platform/scope.js'
export const AUDIT_READER = Symbol('audit.reader')
export const AUDIT_WRITER = Symbol('audit.writer')
export type AuditEvent =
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
  | 'tool.retry'
  | 'tool.succeeded'
  | 'tool.failed'
  | 'tool.cancelled'
export type AuditInput = Readonly<{
  evidence?: import('@aria/contracts').CalendarEvidence
  scope: Scope
  taskId: string
  callId: string
  toolId: string
  version: string
  attempt: number
  policyRevision: number
  event: AuditEvent
  code: string
}>
export interface ReceiptAudit {
  duplicateReceipt(userId: string, callId: string): Promise<void>
}
export interface AuditWriter {
  append(input: AuditInput): Promise<void>
}
export interface DeletionAudit {
  recordDeletion(scope: Scope): Promise<void>
}
export interface AuditReader {
  search(scope: Scope): Promise<AuditItem[]>
}

export type SecurityEvent =
  | 'model.saved'
  | 'model.deleted'
  | 'model.default'
  | 'model.assistant'
  | 'model.conversation'
  | 'settings.changed'
  | 'plugin.enabled'
  | 'plugin.disabled'
  | 'tool.enabled'
  | 'tool.disabled'
  | 'device.code'
  | 'device.rejected'
  | 'device.paired'
  | 'device.revoked'
  | 'device.root'
  | 'directory.requested'
  | 'directory.browsed'
  | 'directory.selected'
  | 'directory.disabled'
  | 'directory.pruned'
  | 'device.calendar'
  | 'calendar.bound'
  | 'calendar.unbound'
  | 'device.bound'
  | 'device.unbound'
  | 'permission.requested'
  | 'permission.rejected'
  | 'permission.replayed'
  | 'permission.cancelled'
  | 'permission.denied'
  | 'permission.directory'
  | 'permission.once'
  | 'permission.task'
  | 'permission.always'
  | 'permission.shell.once'
  | 'permission.shell.task'
  | 'permission.shell.always'
  | 'permission.shell.denied'
  | 'permission.shell.used'
  | 'permission.revoked'
export interface SecurityAudit {
  security(
    userId: string,
    event: SecurityEvent,
    revision: number,
    assistantId?: string,
    reference?: string,
  ): Promise<void>
  history(userId: string, pluginAssistant?: string): Promise<import('@aria/contracts').SecurityEntry[]>
}
