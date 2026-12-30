import type { Scope } from '../../../platform/scope.js'
// Plugins 公开契约。其他模块只能导入本文件。
// 事务类别：search、load 只读。

export const SKILL_CATALOG = Symbol('plugins.skill-catalog')

/** 技能由某个用户的某个助手启用，检索和加载都按助手隔离。 */
export type AssistantRef = Readonly<{ userId: string; assistantId: string }>

/** 与清单 Schema 的 facts 一致。Plugins 不依赖 Tasks，由 Agent 映射为任务事实声明。 */
export type SkillFact = Readonly<{
  id: string
  type: 'string' | 'integer' | 'number' | 'boolean' | 'date' | 'datetime' | 'duration' | 'enum'
  description: string
  required?: boolean
  unit?: 'second' | 'minute' | 'hour' | 'day'
  values?: readonly string[]
  minimum?: number
  maximum?: number
  maxLength?: number
  relativeTime?: boolean
}>

export type Egress = Readonly<{ kind: 'none' } | { kind: 'third_party'; hosts: readonly string[] }>

export type LocalImplementation =
  | { kind: 'script' | 'codex'; path: string; source: string }
  | { kind: 'https'; url: string }
  | {
      kind: 'extension'
      isolated: boolean
      assistant: string
      key: string
      revision: string
      tool: string
      label: string
    }
  // Synthesized only by the desktop host, never parsed from a package.
  | {
      kind: 'shell'
      execution?: { assistantId: string; conversationId: string; taskId: string; callId: string; session: string }
      command: import('../../../platform/project.js').ShellPolicy
      directory?: import('@aria/contracts').DirectoryTarget
    }
export type ToolDecl = Readonly<{
  /** Private immutable text from the selected Codex skill. Never part of a model schema. */
  references?: Readonly<Record<string, string>>
  implementation?: LocalImplementation
  id: string
  target: 'server' | 'device'
  effect: 'read' | 'write'
  permission: string
  egress: Egress
  longRunning: boolean
  description: string
  permissionReason: string
  inputSchema: Readonly<Record<string, unknown>>
  outputSchema: Readonly<Record<string, unknown>>
}>

export type SkillSummary = Readonly<{
  id: string
  pluginId: string
  version: string
  name: string
  description: string
}>

export type SkillHit = SkillSummary & Readonly<{ score: number }>

export type SearchSkills = Readonly<{
  assistant: AssistantRef
  /** 用户原话，避免模型改写丢掉关键信息。 */
  query: string
  /** 意图识别给出的检索词。 */
  keywords?: readonly string[]
  eligible?: (skill: LoadedSkill) => Promise<boolean>
  limit?: number
}>

/** ambiguous：前几名分数接近，需要模型根据描述选择或放弃。检索出错与空结果分开返回。 */
export type SearchResult =
  Readonly<{ ok: true; hits: readonly SkillHit[]; ambiguous: boolean }> | Readonly<{ ok: false; code: 'INDEX_ERROR' }>

export type LoadedSkill = SkillSummary &
  Readonly<{
    instructions: string
    facts?: readonly SkillFact[]
    /** Host-only v2 snapshot. Never serialized into model tool schemas. */
    binding?: string
    toolDigests?: Readonly<Record<string, string>>
    shell?: true
    optionalTools?: readonly string[]
    toolVersions?: Readonly<Record<string, string>>
    tools: readonly ToolDecl[]
  }>

export type LoadSkill = Readonly<{
  assistant: AssistantRef
  skillId: string
  /** 恢复任务时传入原版本；版本已变化时返回 VERSION_CHANGED，由 Agent 重新选择。 */
  version?: string
}>

export type LoadResult =
  | Readonly<{ ok: true; skill: LoadedSkill }>
  | Readonly<{ ok: false; code: 'NOT_FOUND' | 'DISABLED' | 'VERSION_CHANGED' }>

export interface SkillCatalog {
  codex(
    assistant: AssistantRef,
    query?: string,
  ): Promise<{ id: string; name: string; description: string; implicit: boolean }[]>
  /** 安装清单仅供启动和展示使用。执行时由 load 和 Access 按实时策略过滤。 */
  installedTools(assistant: AssistantRef): readonly ToolDecl[]
  search(input: SearchSkills): Promise<SearchResult>
  load(input: LoadSkill): Promise<LoadResult>
}

export type ReplyHook = {
  instruction: string
  visible(text: string, partial?: boolean): string
  save(text: string): Promise<void>
}
// Trusted, compiled-in desktop extension. Skill manifests cannot register hooks.
// disable runs inside the same transaction as the assistant's plugin preference.
export interface ConversationPlugin {
  readonly manifest: Readonly<{ id: string; name: string; version: string; description: string }>
  init(isEnabled: (assistantId: string) => Promise<boolean>): Promise<void>
  disable(assistantId: string): Promise<void>
  forReply(scope: Scope, seq: number, recipient: string, query: string): Promise<ReplyHook | undefined>
  bind(scope: Scope, seq: number, recipient: string, selection: unknown): Promise<void>
  context(scope: Scope, seq: number, recipient: string): Promise<string | undefined>
  clear(scope: Scope): Promise<void>
}

/** One host-selected snapshot. A skill references tools by qualified id, never by short name. */
export type RegisteredTool = Readonly<{ pluginId: string; version: string; digest: string; tool: ToolDecl }>
export type RegisteredSkill = SkillSummary &
  Readonly<{
    instructions: string
    keywords: readonly string[]
    examples: readonly string[]
    toolIds: readonly string[]
    dependencies?: readonly import('@aria/contracts').ToolDependency[]
    facts?: readonly SkillFact[]
  }>
export interface ToolRegistry {
  get(id: string): RegisteredTool | undefined
  all(): readonly RegisteredTool[]
}
export interface SkillRegistry {
  all(): readonly RegisteredSkill[]
}
