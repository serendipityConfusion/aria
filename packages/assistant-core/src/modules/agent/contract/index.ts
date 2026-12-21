import type {
  ChatSnapshot,
  ConversationItem,
  Principal,
  Submission,
  TimelineEvent,
  ToolCallDetail,
} from '@aria/contracts'
import type { Scope } from '../../../platform/scope.js'

export const AGENT_COMMANDS = Symbol('agent.commands')
export const AGENT_QUERIES = Symbol('agent.queries')
export interface AgentCommands {
  leave(assistantId: string): Promise<void>
  decide(scope: Scope, action: import('@aria/contracts').PermissionAction): Promise<void>
  create(owner: Principal): Promise<string>
  organize(scope: Scope, change: unknown): Promise<void>
  remove(scope: Scope): Promise<void>
  submit(
    scope: Scope,
    id: string,
    text: string,
    modelRouteId?: string,
    fileVersion?: number,
    reasoningEffort?: import('@aria/contracts').ReasoningEffort,
    selection?: unknown,
    steps?: import('@aria/contracts').StepOptions,
  ): Promise<Submission>
}
export interface AgentQueries {
  list(owner: Principal): Promise<ConversationItem[]>
  toolCall(scope: Scope, callId: string): Promise<ToolCallDetail>
  snapshot(scope: Scope): Promise<ChatSnapshot>
  events(scope: Scope, after: number): Promise<readonly TimelineEvent[]>
  subscribePreview(scope: Scope, notify: (preview: import('@aria/contracts').AnswerPreview | null) => void): () => void
  subscribe(scope: Scope, notify: () => void): () => void
}

export const USER_ACTIONS = Symbol('agent.user-actions')
export interface UserActions {
  act(scope: Scope, action: import('@aria/contracts').WriteAction): Promise<void>
}
