import type { DeviceChange, DeviceStatus, Principal } from '@aria/contracts'
export const DEVICES = Symbol('devices.management')
export interface DeviceManagement extends DeviceOperations {
  selectDirectory(principal: Principal, change: import('@aria/contracts').FileScopeChange, id?: string): Promise<string>
}
export interface DeviceOperations {
  chooseDirectory(principal: Principal, revision: number): Promise<{ rootId: string | null }>
  browse(
    principal: Principal,
    query: import('@aria/contracts').DirectoryQuery,
  ): Promise<import('@aria/contracts').DirectoryPage>
  status(principal: Principal): Promise<DeviceStatus>
  issue(principal: Principal): Promise<{ code: string; expiresAt: number }>
  change(principal: Principal, change: DeviceChange): Promise<void>
}
export type DeviceRead = {
  tool: 'reports.read' | 'reports.search' | 'files.search' | 'files.read' | 'files.write'
  write?: { mode: import('@aria/contracts').FileWritePreview['mode']; expected: string | null; text: string }
  userId: string
  assistantId: string
  taskId: string
  callId: string
  attempt: number
  revision: number
  rootId: string
  conversationId?: string
  directory?: import('@aria/contracts').DirectoryRef
  additional?: import('@aria/contracts').DirectoryTarget[]
  relativePath: string
  filter?: import('@aria/contracts').ReportFilter | import('@aria/contracts').FileFilter
  dispatchedAt: number
  dispatchTimeoutMs: number
  executionTimeoutMs: number
}
export interface DeviceTransport {
  supportsFileWrite(): boolean
  ready(revision: number): boolean
  read(
    input: DeviceRead,
    signal: AbortSignal,
    onAccepted: () => Promise<void>,
  ): Promise<{ code: string; phase?: 'dispatch' | 'execution'; data?: Record<string, unknown> }>
  acknowledge(callId: string, attempt: number): void
}

export type CalendarRequest = {
  deviceId: string
  calendarId: string
  revision: number
  assistantId: string
  taskId: string
  callId: string
  tool: 'calendar.create' | 'calendar.free_busy'
  version: '1.0.0'
  deadline: number
  paramsHash: string
} & (
  | { mode: 'lookup' }
  | { mode: 'probe'; params: { start: number; end: number; until: number } }
  | { mode: 'create'; params: { start: number; end: number; until: number; title: string; reminder?: number } }
)
export const calendarAccessErrors = [
  'CALENDAR_ACCESS_DENIED',
  'CALENDAR_RESTRICTED',
  'CALENDAR_ACCESS_TIMEOUT',
  'CALENDAR_UNAVAILABLE',
  'CALENDAR_CHANGED',
] as const
export function isCalendarAccessError(code: unknown): code is (typeof calendarAccessErrors)[number] {
  return calendarAccessErrors.some((value) => value === code)
}
export type CalendarResult =
  | { code: 'FREE'; start: number }
  | { code: 'OK'; receiptId: string }
  | {
      code:
        | (typeof calendarAccessErrors)[number]
        | 'UNKNOWN'
        | 'MISSING'
        | 'NOT_EXECUTED'
        | 'PRECONDITION_CHANGED'
        | 'PERMISSION_DENIED'
        | 'DEADLINE_PASSED'
        | 'DEVICE_OFFLINE'
        | 'DEVICE_UPDATE_REQUIRED'
        | 'PARAMS_MISMATCH'
    }
export interface CalendarTransport {
  calendar(request: CalendarRequest, signal: AbortSignal): Promise<CalendarResult>
}

// 执行器连接的帧契约。Web 使用 WS，桌面使用宿主私有管道。
import type { EventEmitter } from 'node:events'
export interface DeviceWire extends EventEmitter {
  readonly readyState: number
  send(data: string): void
  ping(): void
  terminate(): void
  close(): void
  pause(): void
  resume(): void
}
