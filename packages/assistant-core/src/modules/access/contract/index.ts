import type { Scope } from '../../../platform/scope.js'

// 按用户、助手、当前策略与工具资源检查访问范围。
// 事务类别：check 只读。

export const ACCESS_POLICY = Symbol('access.policy')

export type AccessCheck = Readonly<
  {
    scope: Scope
    profileId: string
  } & (
    | { operation: 'model_input' | 'compact_input' }
    | {
        operation: 'tool_read' | 'tool_write'
        toolId: string
        permission: string
        target: 'server' | 'device'
        localTool?: 'script' | 'codex' | 'https'
        resource?: Resource
      }
  )
>

export type AccessDecision = Readonly<{
  decision: 'allow' | 'deny' | 'request'
  reason: string
  /** 仅在通过身份和归属校验后提示所缺的设置，不含目录或设备信息。 */
  calendar?: { deviceId: string; device: string; id: string; alias: string; permissionsEnabled: boolean }
  grantId?: string
  setupReason?: import('@aria/contracts').DeviceSetupReason
  rootId?: string
  directory?: import('@aria/contracts').DirectoryRef
  /** 仅供本会话的对话模型使用，只含已确认的目录别名和相对子路径。 */
  modelDirectories?: readonly string[]
  /** 多目录检索返回路径的来源，由当前会话授权生成。 */
  sources?: readonly { rootId: string; prefix: string }[]
  additional?: import('@aria/contracts').DirectoryTarget[]
  /** 判定所依据的策略版本，策略变化后据此作废摘要和确认。 */
  policyRevision: number
}>

export interface AccessPolicy {
  check(input: AccessCheck): Promise<AccessDecision>
}

export const IDENTITY = Symbol('access.identity')
export type Session = { csrf: string; authenticated: boolean; registered: boolean }
export type Identity = {
  session(id: string): Session | undefined
  authenticate(id: string): Pick<Scope, 'userId' | 'assistantId'> | null
} & (
  | { mode: 'local' }
  | {
      mode: 'passkey'
      recent(id: string): boolean
      open(): string
      options(id: string, code: unknown): Promise<object>
      verify(id: string, answer: unknown): Promise<string>
      logout(id: string): void
    }
)

import type {
  DeviceChange,
  DeviceStatus,
  PermissionCard,
  PermissionChoice,
  RootInfo,
  Principal,
  PluginChange,
  PluginPanel,
} from '@aria/contracts'
export type Resource = {
  version?: string
  writePlan?: { expiresAt: number }
  sessionFile?: { id: string }
  recipient?: string
  localTool?: 'script' | 'codex' | 'https'
  endpoint?: string
  taskId: string
  callId: string
  params: Record<string, unknown>
}
export type Grant = {
  assistantId: string
  toolId: string
  choice: PermissionChoice
  taskId: string
  callId: string
  pathHash: string
}
// Reserved logical target. A physical EventKit identifier never leaves the Mac.
export const SYSTEM_CALENDAR_ID = 'system-default'
export type DevicePolicy = {
  calendarId: string | null
  calendarWrite: boolean
  calendarRead: boolean
  fileSearch: boolean
  fileRead: boolean
  reportRead: boolean
  search: boolean
  revision: number
  enabled: boolean
  rootId: string | null
  rootIds: string[]
  selectableRootIds: string[]
  deviceId: string | null
  grants: Grant[]
}
export interface DeviceAccess {
  status(
    principal: Principal,
  ): Promise<
    Pick<
      DeviceStatus,
      | 'roots'
      | 'calendar'
      | 'calendarBound'
      | 'calendarEnabled'
      | 'revision'
      | 'enabled'
      | 'bound'
      | 'destination'
      | 'available'
      | 'grants'
      | 'searchEnabled'
      | 'fileSearchEnabled'
      | 'filePluginDisabled'
      | 'fileReadEnabled'
      | 'reportReadEnabled'
    >
  >
  sync(): Promise<DevicePolicy>
  directoryScopes(): Promise<string[]>
  setDevice(
    deviceId: string | null,
    name: string,
    root: RootInfo | null,
    calendar?: RootInfo | null,
    systemCalendar?: boolean,
    additional?: RootInfo[],
  ): Promise<void>
  change(action: Exclude<DeviceChange, { kind: 'confirm' | 'revoke' }>): Promise<void>
}
export interface ReadAccess extends AccessPolicy, Pick<PermissionLifecycle, 'fileScope'> {
  request(
    scope: Scope,
    toolId: string,
    resource: Resource,
    revision: number,
    policyRevision: number,
    purpose: string,
  ): Promise<PermissionCard>
  review(scope: Scope, card: PermissionCard, resource: Resource, choice: PermissionChoice): Promise<number>
  localData(scope: Scope, policyRevision: number, fileRoots?: readonly string[]): Promise<void>
}
export interface FileScopePolicy {
  selectDirectory(scope: Scope, change: import('@aria/contracts').FileScopeChange): Promise<void>
}
export interface PermissionLifecycle {
  fileScope(scope: Scope): Promise<import('@aria/contracts').ConversationFiles | undefined>
  revision(): Promise<{ revision: number; enabled: boolean }>
  recordSkipped(scope: Scope, reason: 'cancelled' | 'replayed' | 'rejected', id: string): Promise<void>
  clear(scope: Scope, taskId?: string): Promise<void>
}

export const PLUGIN_MANAGEMENT = Symbol('access.plugin-management')
export interface PluginManagement {
  list(principal: Principal): Promise<PluginPanel>
  change(principal: Principal, change: PluginChange): Promise<PluginPanel>
}
export interface ModelPolicy {
  blocksModelChange(scope: Scope): Promise<boolean>
  changeRecipient(next: string): Promise<void>
}
export interface PluginPolicy {
  preferences(principal: Principal): Promise<{ revision: number; disabled: string[] }>
  setPreference(principal: Principal, change: PluginChange): Promise<boolean>
}
