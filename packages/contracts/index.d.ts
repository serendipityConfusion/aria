import type { HandoffStatus } from './handoff.js'
export * from './handoff.js'
export type Principal = { userId: string; assistantId: string }
export type ChatMessage = {
  personalRefs?: PersonalRef[]
  seq: number
  role: 'user' | 'assistant'
  content: string
  time: string
}
export type TimelineEvent = {
  seq: number
  type: string
  stepId?: string
  taskId?: string
  time: string
  data: Readonly<Record<string, unknown>>
}
export type ConversationAttention =
  'permission' | 'shell' | 'write' | 'calendar' | 'reconcile' | 'device' | 'retry' | 'input' | 'paused' | 'files'
export type ConversationItem = {
  latestTask?: 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled'
  attention?: ConversationAttention
  handoffs?: HandoffStatus[]
  conversationId: string
  title: string
  updated?: number
  archived?: boolean
}
export type AnswerPreview = { taskId: string; stepId: string; messageSeq: number; text: string }
export type ConversationModel = {
  inputBudget?: number
  reasoningEffort?: ReasoningEffort
  id: string | null
  name: string
  model: string
  profile: string
  destination: string
  destinations: string[]
  modelRouteId: string
  deviceAllowed: boolean
}
// The client owns the endpoint, model name, credentials and any display labels.
export type LocalModelBudget = Pick<ModelDraft, 'format' | 'contextWindow' | 'maxOutputTokens'>
export type LocalModelNotice = { requestId: string; routeId: string; cancelled?: true }
export type LocalModelChunk = {
  ticket: string
  seq: number
  data: string
  done: boolean
  status: number
  stream: boolean
}
export type ConversationModelChange = {
  local?: LocalModelBudget
  id: string | null
  confirm: true
  revision: number
  modelRouteId: string
}
export type DirectoryRef = { path: string; identity: string }
export type DirectoryQuery = { rootId: string; revision: number; path: string; after?: string; forConversation?: true }
export type DirectoryPage = { names: string[]; more: boolean; identity: string }
export type DirectoryTarget = DirectoryRef & { rootId: string }
export type FileScopeChange = {
  // Explicit consent to enable only the current assistant's files plugin with this grant.
  enableFilePlugin?: true
  // Only on creation, when the directory is selected before the first message.
  model?: ConversationModelChange
  version: number
  revision: number
  confirm: true
  forConversation?: true
  directory: DirectoryTarget | null
  additional?: DirectoryTarget[]
}
export type ConversationFiles = {
  pruned?: boolean
  version: number
  state: 'selected' | 'disabled' | 'revoked'
  directories?: (DirectoryTarget & { alias: string })[]
  root?: RootInfo
  path?: string
}
export type FileReceipt = { callId: string; name: string; bytes: number }
export type ProjectMode = 'auto' | 'explain' | 'plan' | 'verify' | 'modify'
export type StepOptions = { modePromptSeq?: number; projectMode?: ProjectMode; stepLimit?: number; continueId?: string }
export type StepBudget = { used: number; limit: number; continueId?: string }
export type ProjectCommand = {
  id: string
  command: string
  result?: string
  completedAt?: number
  exitCode?: number
  state: 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'stopped' | 'unknown'
  check?: 'test' | 'build' | 'check'
  stale: boolean
}
export type ShellJob = {
  conversationId: string
  callId: string
  taskId: string
  mode: string
  elapsedMs: number
  timeoutMs: number
}
export type RunLimit = { tokens: number; minutes: number; cost: number; rate: number; priority: number }
export type RunItem = RunLimit & {
  taskId: string
  conversationId: string
  paused: string
  active: boolean
  used: number
  unknown: number
  elapsed: number
  revision: number
}
export type ToolInventory = { tools: { name: string; paths: string[] }[]; managed: string[] }
export type RepoState = {
  branch: string
  head: string
  history: string
  status: string
  remote: string
  cleanIndex: boolean
}
export type ProjectOptions = { settings?: ShellSettings; instructions?: boolean }
export type ShellSettings = {
  managed?: string[]
  build?: boolean
  gradle?: boolean
  timeout: number
  path: 'brew' | 'system'
  env: Record<string, string>
}
export type ScratchChange = {
  hunks?: { line: number; before: string; after: string }[]
  name: string
  before: string | null
  after: string | null
}
export type ScratchPreview = { changes: ScratchChange[]; skipped: number }
export type ScratchBatch = { expires?: number; id: string; applied: boolean; count: number; skipped: number }
export type ProjectGuidance = { taskId: string; version: number; previous: string; steps: string[]; note: string }
export type ProjectStatus = {
  guidance?: { id: string; note: string; steps: string[] }
  shellLogs?: { id: string; exitCode: number; timedOut: boolean; truncated: boolean }[]
  runSummary?: { writes: string[]; checks: number; failures: number }
  batches?: ScratchBatch[]
  needsCheck: boolean
  lastCheck?: ProjectCommand
  failedCheck?: ProjectCommand
  plan?: { steps: string[]; completed: number; dependencies?: number[][] }
  commands: ProjectCommand[]
  changes: { id: string; name: string; callId?: string }[]
  undoneCalls?: string[]
}
export type ChatSnapshot = {
  project?: ProjectStatus
  handoffs?: HandoffStatus[]
  /** Successful file operations only. No directory, candidate list or file contents. */
  fileReceipts?: readonly FileReceipt[]
  fileScope?: ConversationFiles
  conversationModel?: ConversationModel
  messages: readonly ChatMessage[]
  events: readonly TimelineEvent[]
  lastEventSeq: number
  task: null | {
    projectMode?: ProjectMode
    taskId: string
    stepId?: string
    retryAvailable: boolean
    stepBudget?: StepBudget
    write?: WriteCard
    permission?: PermissionCard
    fileChoices?: FileChoices
    inputChoices?: readonly string[]
    status:
      | 'running'
      | 'waiting_confirmation'
      | 'reconciling'
      | 'waiting_permission'
      | 'waiting_device'
      | 'waiting_input'
      | 'completed'
      | 'cancelled'
      | 'failed'
    mode: 'unselected' | 'general' | 'skill'
    skill: { id: string; version: string } | null
  }
}
export type RuntimeSettings = {
  configurationId: string
  plugins: string[]
  destination: string
  proxied: boolean
  contextWindow: number
  maxOutputTokens: number
  compact: {
    separate?: boolean
    profile: string
    destination: string
    proxied: boolean
    model: string
    triggerRatio: number
    keepRecentTurns: number
    maxSummaryTokens: number
  }
  tools: {
    id: string
    bound: boolean
    executionTimeoutMs: number
    dispatchTimeoutMs: number
    maxRetries: number
    egress: string[]
  }[]
}
export type SessionInfo = {
  reasoningEffort?: ReasoningEffort
  modelRouteId?: string
  settings?: RuntimeSettings
  authMode: 'local' | 'account'
  authenticated: boolean
  csrf: string
  profile: string
  model: string
}
export type Submission = { taskId: string | null; messageSeq: number | null }
export type TokenPrice = { input: string; output: string; currency: string }
export type UsageRow = Pick<
  ModelAttempt,
  | 'requestId'
  | 'model'
  | 'localBinding'
  | 'startedAt'
  | 'status'
  | 'attempt'
  | 'purpose'
  | 'inputTokens'
  | 'outputTokens'
  | 'usageState'
  | 'usageReason'
  | 'priceSnapshot'
> & { seq: string; conversationId: string }
export type UsageLedger = { rows: UsageRow[]; prices: { binding: string; price: TokenPrice }[]; more: boolean }
/** Only the provider's displayable text or summary. Never the encrypted or signed payload. */
export type TraceReasoning = { kind: 'text' | 'summary' | 'hidden'; text: string; truncated?: boolean }
/** Read on demand. Chat replies and tool results are linked to their existing records. */
export type ModelTraceDetail = {
  reasoning?: TraceReasoning
  output?:
    | { kind: 'intent'; relation: 'new' | 'continue' | 'cancel'; keywords: string[] }
    | { kind: 'selection'; indices: number[] }
    | { kind: 'call'; tools: string[] }
}
export type ModelAttempt = {
  hasTrace?: boolean
  reasoningKind?: TraceReasoning['kind'] | null
  summaryRevision?: number | null
  usageState?: 'reported' | 'partial' | 'unknown' | null
  usageReason?: 'no_usage' | 'incomplete' | 'cancelled' | 'timeout' | 'invalid_response' | 'interrupted' | null
  priceSnapshot?: TokenPrice | null
  /** Opaque local route at request time. The client alone resolves the model name. */
  localBinding?: string | null
  /** Stable log row ID. Absent from snapshots produced by older servers. */
  requestId?: string
  reasoningEffort?: ReasoningEffort
  startedAt: string
  errorCode: string | null
  responseIssue?: string | null
  stepId: string | null
  profileId: string
  model: string
  purpose: string
  status: string
  attempt: number
  messageSeqs: number[]
  toolVersions: string[]
  resultRefs: { callId: string; attempt: number }[]
  destination: string
  action: string | null
  durationMs: number | null
  inputTokens: number | null
  outputTokens: number | null
}
export type ToolAttempt = {
  attempt: number
  startedAt: string
  durationMs: number | null
  code: string | null
  phase: 'dispatch' | 'execution' | null
}

export type ToolCallDetail = {
  selected?: { line?: number }
  callId: string
  toolId: string
  skillId: string
  version: string
  target: 'server' | 'device'
  status: 'pending' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled'
  code: string | null
  policyRevision: number
  policy: { maxRetries: number; dispatchTimeoutMs: number; executionTimeoutMs: number }
  params: Record<string, string | number> | null
  result: Record<string, string | number | boolean> | null
  attempts: ToolAttempt[]
}

export type CalendarEvidence = {
  permissionsEnabled: boolean
  grantId?: string
  deviceId: string
  calendarId: string
  revision: number
  confirmationRef?: string
  receiptRef?: string
  durationMs?: number
}
export type AuditItem = {
  evidence?: CalendarEvidence | null
  time: string
  taskId: string
  callId: string
  toolId: string
  version: string
  attempt: number
  policyRevision: number
  event: string
  code: string
}

export type PermissionChoice = 'once' | 'task' | 'always' | 'deny'
export type ReportFilter = { allowUndated?: true; keyword: string; week: number; year: number }
export type FileFilter = {
  extension: string
  keyword: string
  mode: 'name' | 'any' | 'count' | 'list' | 'stat'
  path?: string
  after?: string
}
export type FileCandidate = {
  kind?: 'file' | 'directory'
  path: string
  modified: number
  size?: number
  line?: number
}
export type FileChoices = {
  toolId: 'files.search' | 'reports.search'
  canRead: boolean
  callId: string
  files: (FileCandidate & { pathOnly?: true })[]
  truncated: boolean
  unmatched: boolean
}
export type PermissionAction = {
  actionId: string
  requestId: string
  revision: number
  choice: PermissionChoice
  writeDigest?: string
}
export type FileWritePreview = { mode: 'create' | 'replace' | 'append'; before: string | null; after: string }
export type PermissionCard = {
  reusableShell?: true
  reusableExtension?: 'task' | 'project'
  shellRequest?: true
  writeDigest?: string
  scriptPreview?: { path: string; source: string; version: string }
  scriptRequest?: boolean
  scriptFiles?: string[]
  writePreview?: FileWritePreview
  operationId?: string
  onceOnly?: boolean
  arguments?: string
  requestId: string
  revision: number
  policyRevision: number
  callId: string
  toolId: string
  expiresAt: number
  purpose: string
  resource: string
  relativePath?: string
  destination: string
}
export type DeviceChange =
  | { kind: 'confirm'; fingerprint: string }
  | { kind: 'revoke'; deviceId: string; revision: number }
  | { kind: 'permissions'; enabled: boolean; revision: number }
  | { kind: 'bindCalendar' | 'unbindCalendar'; calendarId: string; revision: number }
  | { kind: 'bind' | 'unbind'; rootId: string; revision: number }
  | { kind: 'revokeGrant'; grantId: string; revision: number }
export type RootInfo = { id: string; alias: string }
export type DeviceSetupReason =
  | 'CALENDAR_UNBOUND'
  | 'DEVICE_NOT_PAIRED'
  | 'ROOT_NOT_SELECTED'
  | 'ROOT_NOT_BOUND'
  | 'DIRECTORY_REQUIRED'
  | 'DEVICE_TOOL_UNBOUND'
  | 'SEARCH_UNBOUND'
  | 'FILES_UNBOUND'
export type SecurityEntry = {
  event: string
  time: string
  revision: number
  assistantId: string | null
  reference: string | null
}
export type DeviceStatus = {
  filePluginDisabled: boolean
  roots: (RootInfo & { bound: boolean })[]
  directoriesSupported: boolean
  conversationDirectoriesSupported: boolean
  multipleDirectoriesSupported: boolean
  calendar: RootInfo | null
  calendarEnabled: boolean
  calendarBound: boolean
  calendarSupported: boolean
  fileSearchEnabled: boolean
  fileReadEnabled: boolean
  filesSupported: boolean
  reportReadEnabled: boolean
  searchEnabled: boolean
  searchSupported: boolean
  enabled: boolean
  bound: boolean
  available: boolean
  destination: string
  revision: number
  device: null | { id: string; name: string; fingerprint: string; online: boolean; root: RootInfo | null }
  pending: null | { fingerprint: string; name: string; expiresAt: number }
  grants: {
    uses?: number
    lastUsed?: string | null
    expires?: string | null
    grantId: string
    assistantId: string
    toolId: string
    resource: string
    choice: PermissionChoice
  }[]
  history: SecurityEntry[]
}

export type WriteAction = {
  actionId: string
  callId: string
  revision: number
  choice: 'confirm' | 'cancel' | 'edit' | 'reconcile' | 'succeeded' | 'not_executed'
  receiptId?: string
}
export type WriteCard = {
  reminder?: number
  callId: string
  revision: number
  policyRevision: number
  expiresAt: number
  manualAfter: number
  device: string
  calendar: string
  title: string
  start: number
  end: number
  phase: 'prepared' | 'confirmed' | 'dispatching' | 'reconciling'
}

export type PluginChange = { id: string; enabled: boolean; revision: number }
export type PluginPanel = {
  assistantId: string
  revision: number
  plugins: {
    id: string
    version: string
    enabled: boolean
    name?: string
    description?: string
    kind?: 'conversation'
    skills: { id: string; name: string; description: string }[]
    tools: (RuntimeSettings['tools'][number] & {
      enabled: boolean
      target: 'server' | 'device'
      effect: 'read' | 'write'
      description: string
      permissionReason: string
    })[]
  }[]
  history: SecurityEntry[]
}

export type ModelFormat = 'openai' | 'openai-responses' | 'anthropic' | 'codex'
/** "on" represents a switch. An absent effort always inherits the default. */
export type ReasoningEffort = 'none' | 'on' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ReasoningCapabilities = {
  levels: ReasoningEffort[]
  defaultEffort?: ReasoningEffort
  thinking?: 'adaptive' | 'budget'
}
export type ReasoningSettings = {
  reasoningEffort?: ReasoningEffort
  reasoning?: { provider?: ReasoningCapabilities; override?: ReasoningEffort[] }
}
export type ModelDraft = ReasoningSettings & {
  temperature?: number | undefined
  timeoutSeconds?: number
  id?: string
  name: string
  format: ModelFormat
  baseUrl: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  anthropicVersion?: string
  proxy: string
  apiKey?: string
  proxyAuth?: string | null
}
export type ModelEntry = Omit<ModelDraft, 'apiKey' | 'proxyAuth' | 'id' | 'format'> & {
  id: string
  format: string
  source: 'server' | 'saved'
  hasApiKey: boolean
  hasProxyAuth: boolean
  inUse: boolean
  conversationCount: number
  usage: { scope: string; main: boolean; compact: boolean }[]
}
export type ModelRoute = { main: string | null; compact: string | null }
export type ModelPanel = {
  localModels: boolean
  revision: number
  profiles: (ModelEntry & { modelRouteId?: string })[]
  environment: { main: string; compact: string }
  defaults: ModelRoute
  assistant: ModelRoute
  effective: { main: string; compact: string }
  allowedOrigins: string[]
  allowedProxies: string[]
  history: SecurityEntry[]
}
export type ModelChange = { revision: number } & (
  | { kind: 'save'; profile: ModelDraft; confirm: true }
  | { kind: 'delete'; id: string; confirm: true; replacementId?: string }
  | ({ kind: 'default' | 'assistant'; confirm: true } & ModelRoute)
)

export type Workspace = { id: string; origin: string; username: string }
export type WorkspaceStatus = { remote: Workspace | null; damaged?: boolean }
export type WorkspaceRequest = {
  method: 'GET' | 'POST' | 'DELETE'
  url: string
  assistant: string
  body?: unknown
  modelRouteId?: string
  fileVersion?: number
}

export type ModelTemplate = {
  schemaVersion: 1
  id: string
  version: string
  name: string
  format: Exclude<ModelFormat, 'codex'>
  baseUrl?: string
  candidates: { name: string; contextWindow: number; maxOutputTokens: number }[]
}
export type Publisher = { name: string; key: string; tags: string[]; category: string }
export type PackageReview = {
  digest: string
  publisher: Publisher
  files: { path: string; text: string }[]
  permissions: string[]
  added: string[]
  removed: string[]
  id: string
  version: string
  token: string
}
export type RegistryRelease = {
  kind: 'model-template' | 'plugin' | 'desktop'
  publisher?: Publisher
  permissions?: string[]
  id: string
  version: string
  digest: string
  bytes: number
  name: string
  description: string
  publishedAt: string
  withdrawn?: string
}
export type CodexInfo = {
  name: string
  implicit: boolean
  scripts: string[]
  executable?: string[]
  references: string[]
  externalTools: boolean
}
export type CodexPackage = {
  sources?: { path: string; text: string }[]
  kind: 'codex-skill'
  files: { path: string; text: string }[]
  scripts: string[]
}
export type ToolDependency = Readonly<{ tool: string; range: string; optional?: boolean }>
export type PluginDiagnostics = {
  exports: string[]
  references: (ToolDependency & {
    skill: string
    status: 'missing' | 'disabled' | 'version' | 'private' | 'cycle' | 'restricted'
    version?: string
    cycle?: string[]
  })[]
}
export type LocalPluginPreview = {
  diagnostics?: PluginDiagnostics
  codex?: CodexInfo
  id: string
  version: string
  name: string
  digest: string
  bytes: number
  tools: {
    id: string
    description: string
    implementation: { kind: 'script' | 'codex'; path: string; source: string } | { kind: 'https'; url: string }
  }[]
  skills: {
    id: string
    name: string
    description: string
    instructions: string
    keywords: readonly string[]
    toolIds: readonly string[]
  }[]
}
export type RegistryPanel = {
  sources: { origin: string; publicKey: string }[]
  trusted: string[]
  desktop: boolean
  updates?: { enabled: boolean; checkedAt?: string; due: boolean }
  system?: Record<string, 'ready' | 'conflict'>
  shell?: 'ready' | 'conflict'
  incompatibleLocal?: number
  damaged?: boolean
  source: { origin: string; publicKey: string; revision: number; checkedAt: string } | null
  releases: RegistryRelease[]
  installed: (RegistryRelease & {
    update?: { version: string; digest: string }
    rollback?: { version: string; digest: string }
    otherSource?: true
    usedBy: string[]
    dependents: string[]
    versions: string[]
    skillSettings: { id: string; name: string; enabled: boolean }[]
    pinned?: boolean
    active: boolean
    origin: string
    local?: true
    diagnostics?: PluginDiagnostics
    tools?: string[]
    codex?: CodexInfo
  })[]
}
export type RegistryAction =
  | { kind: 'forget'; origin: string; publicKey: string }
  | { kind: 'revoke'; key: string }
  | { kind: 'cancelReview'; token: string }
  | { kind: 'review'; digest: string }
  | { kind: 'accept'; digest: string; token: string; key: string; confirm: true }
  | { kind: 'uninstall' | 'purge'; digest: string; confirm: true; versions: string[] }
  | { kind: 'skill'; digest: string; skill: string; enabled: boolean }
  | { kind: 'connect'; origin: string; publicKey: string }
  | { kind: 'refresh' | 'disconnect' | 'sync' }
  | { kind: 'automatic'; enabled: boolean; origin: string; publicKey: string }
  | { kind: 'rollback' | 'update'; digest: string; target: string }
  | { kind: 'download'; digest: string }
  | { kind: 'enable'; digest: string }
  | { kind: 'disable'; digest: string; dependents?: string[] }
export type RegistryResult = {
  review?: PackageReview
  updated?: string[]
  panel: RegistryPanel
  template?: ModelTemplate
}

// Desktop-local Agent views. RPC identifiers and executable paths stay in the host.
export type CodexProject = { grant: string; path: string }
/** Host observation times (epoch ms), separate from CLI tool durations. */
export type CodexTurnTiming = {
  submitted: number
  started?: number
  lastProgress?: number
  ended?: number
  outcome?: 'completed' | 'failed' | 'interrupted'
  output: { first: number; last: number }[]
}
export type CodexEntry = {
  /** Model reported at the beginning of this turn, independent of later settings. */
  turnModel?: string
  timing?: CodexTurnTiming
  /** Consecutive CLI retry notifications, never raw transport diagnostics. */
  networkRetries?: number
  /** Optional host metadata. Older transcripts contain only entry IDs and display fields. */
  turnId?: string
  startedAtMs?: number
  durationMs?: number
  /** Only set when a native approval explicitly identifies the tool item. */
  toolEntryId?: string
  personalRefs?: PersonalRef[]
  id: string
  kind:
    | 'user'
    | 'answer'
    | 'reasoning'
    | 'command'
    | 'file'
    | 'plan'
    | 'diff'
    | 'notice'
    | 'tool'
    | 'commentary'
    | 'approval'
  title: string
  text: string
  status?: string
  agent?: string
}
export type CodexApproval = {
  turnId?: string
  toolEntryId?: string
  startedAtMs?: number
  extension?: 'install' | 'app' | 'check' | 'inspect' | 'oauth' | 'waiting'
  reason?: string
  key: string
  agent?: string
  title: string
  detail: string
  questions?: { label: string; options: string[]; optional?: boolean; choice?: boolean }[]
}
export type CodexMode = 'auto' | 'chat' | 'plan' | 'execute'
export type CodexSummary = {
  handoffs?: HandoffStatus[]
  archived?: boolean
  scratch?: boolean
  mode?: CodexMode
  id: string
  title: string
  path: string
  status: 'idle' | 'starting' | 'running' | 'stopping' | 'interrupted' | 'failed' | 'completed'
  updated: number
  waiting: boolean
}
export type CodexProfile = 'local' | 'aria'
/** Read-only identity from a legacy snapshot. Contains no credentials and cannot authorize a new request. */
export type CodexGateway = {
  id: string
  name: string
  baseUrl: string
  model: string
  effort: string
  format: 'openai' | 'openai-responses' | 'codex'
}
export type CodexSettings = {
  gateway?: CodexGateway
  model: string
  effort: string
  disabled: string[]
  permissions?: 'read-only' | 'on-request'
}
export type CodexNative = {
  features: { name: string; enabled: boolean }[]
  plugins: { name: string; enabled: boolean }[]
  apps: { name: string; enabled: boolean; callable: boolean }[]
  hooks: { event: string; type: string; enabled: boolean; trust: string; plugin: string }[]
  warnings: string[]
}
export type CodexPlugin = {
  id: string
  key: string
  name: string
  marketplace: string
  version: string
  summary: string
  installed: boolean
  enabled: boolean
  available: boolean
}
export type CodexMarketplace = { plugins: CodexPlugin[]; partial: boolean }
export type CodexPluginPreview = {
  plugin: CodexPlugin
  confirmation: string
  source: string
  description: string
  skills: string[]
  hooks: string[]
  servers: string[]
  apps: string[]
  tasks: number
}
export type CodexApp = {
  key: string
  name: string
  origin: string
  state: 'connected' | 'disabled' | 'unavailable' | 'connect' | 'unknown'
}
export type CodexInstall = { apps: CodexApp[]; enabled: boolean | null }
export type CodexConnections = { apps: CodexApp[]; partial: boolean }
export type CodexConsent = { key: string; origin: string; name: string }
export type AgentSkill = { id: string; name: string; scope: string; description: string }
export type AgentModel = { id: string; label: string; efforts: string[]; defaultEffort: string; ultraEffort?: string }
export type AgentServer = { name: string; enabled: boolean }
export type AgentServerStatus = {
  name: string
  status: string
  auth: string
  tools: string[]
  oauth?: { key: string; origin: string }
}
export type CodexResources = {
  account: { type: string; email: string; plan: string } | null
  provider: string
  defaultModel: string
  defaultEffort: string
  models: AgentModel[]
  skills: AgentSkill[]
  servers: AgentServer[]
  warnings: string[]
}
export type CodexModelDisplay = { model: string; effortPreset: string; effectiveEffort: string }
export type CodexSnapshot = CodexSummary & {
  modelWait?: { since: number; stopAt?: number }
  deviceTools?: boolean
  fileScope?: ConversationFiles
  devicePermission?: PermissionCard
  calendar?: WriteCard
  /** The host can start a fresh Codex thread for this unanswered first request. */
  canRecover?: boolean
  canEditRetry?: boolean
  /** The last failed turn still has an uncertain dispatch or operation. */
  failureUncertain?: boolean
  canResume?: boolean
  canSteer?: boolean
  /** Legacy usage from versions with a separate intent request. */
  decisionTokens?: number
  usage?: { input: number; output: number; cached: number; reasoning: number; total: number }
  profile?: CodexProfile
  settings?: CodexSettings
  /** Resolved native preset, including an inherited choice. Omitted in older conversations. */
  effortPreset?: string
  /** Responses effort for display only. Never use it to replace a Codex preset. */
  effectiveEffort?: string
  runId: string
  model: string
  revision: number
  entries: CodexEntry[]
  approvals: CodexApproval[]
  truncated: boolean
}

export type PersonalKind = 'profile' | 'preference' | 'memory' | 'knowledge' | 'todo'
export type MemoryPolicy = { enabled: boolean; version: string | null }
export type PersonalSelection = PersonalRef[] | { automatic: string; items: PersonalRef[] }
export type PersonalSource = {
  user?: boolean
  engine: 'codex' | 'chat'
  conversation: string
  message: string
  title: string
}
export type PersonalRef = { id: string; version: string }
export type PersonalOrigin = { title: string; text?: string; source?: PersonalSource }
export type PersonalImport = { title: string; text: string }
export type PersonalDraft = { tags?: string[]; kind: PersonalKind; text: string; pinned: boolean }
export type PersonalItem = PersonalRef &
  PersonalDraft & {
    automatic?: boolean
    created: number
    updated: number
    source?: PersonalSource
    completedAt?: number
    savedText?: string
    origins?: PersonalOrigin[]
    done: boolean
  }
export type PersonalChange =
  | { action: 'import'; entries: PersonalImport[] }
  | { action: 'deleteMany'; refs: PersonalRef[] }
  | { action: 'merge'; refs: PersonalRef[]; entry: PersonalDraft }
  | { action: 'save'; entry: PersonalDraft; source?: PersonalSource }
  | ({ action: 'save'; entry: PersonalDraft } & PersonalRef)
  | ({ action: 'toggle' | 'delete' } & PersonalRef)

export type LocalMetric = 'shown' | 'attached' | 'undo' | 'template'
export type UsageCounts = Record<
  LocalMetric | 'enabled' | 'disabled' | 'turns' | 'files' | 'calendar' | 'memories',
  number
>
export type { ModelChoice, ProviderDescriptor, ModelPrefs, ModelRef, CodexModels } from './providers.js'

export type ExtensionConfig = {
  name: string
  kind: 'stdio' | 'mcp' | 'cli' | 'get' | 'post' | 'script' | 'skill'
  target: string
  args: string[]
  keywords: string[]
  instructions: string
  schema: Record<string, unknown>
}
export type ExtensionTool = { name: string; description: string; schema: Record<string, unknown> }
export type ExtensionItem = ExtensionConfig & {
  key: string
  revision: string
  version: number
  enabled: boolean
  disabled: string[]
  tools: ExtensionTool[]
  secretKeys: string[]
  previous?: number
}
export type ExtensionPanel = {
  revision: number
  items: ExtensionItem[]
  logs: { time: number; name: string; operation: string; ms: number; status: string }[]
}
