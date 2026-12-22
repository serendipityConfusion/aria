import type { Runtime } from '@aria/assistant-core'
import { scheduleTodo } from './todo.js'
import type { ConversationPlugin } from '@aria/assistant-core/contracts/plugins'
import type { Database } from '@aria/assistant-core/platform/db'
import type { Scope } from '@aria/assistant-core/platform/scope'
import type { WorkspaceRequest } from '@aria/contracts'
import { memoryPluginId } from '@aria/contracts/personal'
import type { CodexTurnExtension } from '../../codex/turn-extension.js'
import { PersonalLibrary } from './personal.js'

// Trusted host plugin. No skill, script or tool receives the library or its key.
export class MemoryPlugin implements ConversationPlugin {
  readonly manifest = {
    id: memoryPluginId,
    version: '1.0.0',
    name: '个人记忆',
    description:
      '在本机加密保存资料、偏好和待办。停用会停止记忆读写和随消息附带，保留已有资料。重新启用后，手动设为随消息附带的资料会恢复。自动记忆需再次开启。',
  }
  private readonly library: PersonalLibrary
  private enabled: (assistant: string) => Promise<boolean> = async () => false
  constructor(
    private db: Database,
    key: Buffer,
    usage?: import('../../usage.js').Usage,
  ) {
    this.library = new PersonalLibrary(db, key, usage)
  }
  async init(isEnabled: (assistantId: string) => Promise<boolean>) {
    await this.library.init()
    this.enabled = isEnabled
  }
  async disable(assistant: string) {
    await this.library.disable(assistant)
  }
  // Keep the permission check in the same transaction as the operation.
  private active<T>(assistant: string, work: () => Promise<T>) {
    return this.db.transaction(async () => {
      if (!(await this.enabled(assistant))) throw Error('PLUGIN_DISABLED')
      return work()
    })
  }
  matches(url: string) {
    return url === 'personal' || url.startsWith('personal/')
  }
  private scheduling = new Set<string>()
  async request({ assistant, url, method, body }: WorkspaceRequest, tools?: Runtime['codexTools']) {
    const lib = this.library
    if (method === 'POST' && url === 'personal/todo' && tools) {
      const input = body as Record<string, unknown>
      if (typeof input?.id !== 'string' || typeof input.version !== 'string') throw Error('INVALID_MESSAGE')
      const id = input.id
      if (this.scheduling.has(id)) throw Error('WRITE_PENDING')
      this.scheduling.add(id)
      try {
        const [item] = await this.active(assistant, () => lib.list(assistant, [id]))
        if (item?.kind !== 'todo' || item.version !== input.version) throw Error('PERSONAL_CHANGED')
        return await scheduleTodo(tools(assistant, id, 'todo'), item, input)
      } finally {
        this.scheduling.delete(id)
      }
    }
    const removedTodos: string[] = []
    const response = await this.active(assistant, async () => {
      switch (method + ' ' + url) {
        case 'GET personal':
          return lib.list(assistant)
        case 'POST personal': {
          const input = body as { action?: string; id?: string; refs?: { id: string }[] }
          const ids =
            input?.action === 'deleteMany' || input?.action === 'merge'
              ? Array.isArray(input.refs)
                ? input.refs.map((r) => r?.id)
                : []
              : input?.id
                ? [input.id]
                : []
          if (ids.some((id) => this.scheduling.has(id))) throw Error('WRITE_PENDING')
          if (tools && ids.length) {
            for (const item of await lib.list(assistant, ids)) {
              if (item.kind !== 'todo') continue
              const status = await tools(assistant, item.id, 'todo').status()
              if (status.call && (input.action === 'delete' || input.action === 'deleteMany'))
                removedTodos.push(item.id)
              if (
                status.write ||
                status.permission ||
                status.detail?.status === 'pending' ||
                status.detail?.status === 'running'
              )
                throw Error('WRITE_PENDING')
            }
          }
          return lib.change(assistant, body)
        }
        case 'POST personal/embedding-input':
          return lib.embeddingInput(assistant, body)
        case 'POST personal/mute':
          return lib.mute(assistant, body)
        case 'GET personal/stamp':
          return { stamp: lib.stamp(assistant) }
        case 'POST personal/automatic':
          await lib.configure(assistant, body)
          break
        case 'GET personal/state':
          break
        default:
          throw Error('INVALID_MESSAGE')
      }
      return {
        stamp: lib.stamp(assistant),
        muted: await lib.muted(assistant),
        policy: await lib.policy(assistant),
        items: await lib.list(assistant),
      }
    })
    // Wait for the device worker outside the library transaction. Never
    // discard its receipt for a pending write or an aborted batch deletion.
    if (tools) for (const id of removedTodos) await tools(assistant, id, 'todo').remove()
    return response
  }
  // Keep the existing on-disk turn bindings and wire format for 0.2.26/27.
  async hasReferences(scope: Scope) {
    // Disabling the plugin hides references but cannot make old answers safe to share.
    return (await this.library.history(scope)).size > 0
  }
  async annotate(scope: Scope, snapshot: import('@aria/contracts').ChatSnapshot) {
    if (!(await this.enabled(scope.assistantId))) return snapshot
    const history = await this.library.history(scope)
    let last: number | undefined
    const messages = snapshot.messages.map((m) => {
      if (m.role === 'user') last = m.seq
      const refs = m.role === 'assistant' && last !== undefined ? history.get(last) : undefined
      return refs ? { ...m, personalRefs: refs } : m
    })
    return { ...snapshot, messages }
  }
  forget(assistant: string, conversation: string) {
    return this.library.forget(assistant, conversation)
  }
  async clear(scope: Scope) {
    await this.forget(scope.assistantId, scope.conversationId)
    return this.library.clear(scope)
  }
  bind(scope: Scope, seq: number, recipient: string, selection: unknown) {
    if (selection === undefined) return this.library.clear(scope)
    return this.active(scope.assistantId, () => this.library.bind(scope, seq, recipient, selection))
  }
  // A disabled plugin must not interrupt ordinary conversation or resume a
  // binding from before the change. Explicit selections fail closed above.
  async context(scope: Scope, seq: number, recipient: string) {
    if (await this.enabled(scope.assistantId)) return this.library.context(scope, seq, recipient)
  }
  async forReply(scope: Scope, seq: number, recipient: string, query: string) {
    if (await this.enabled(scope.assistantId)) return this.library.forReply(scope, seq, recipient, query)
  }
  async codex({ assistant, body }: WorkspaceRequest, selection: unknown): Promise<CodexTurnExtension> {
    const { id, messageId, text } = body as Record<string, unknown>
    const prepare = () =>
      this.active(assistant, () => {
        if (typeof id !== 'string') throw Error('INVALID_MESSAGE')
        return this.library.prepare(assistant, selection, id)
      })
    // Reject stale selections before accepting a message. Re-resolve by version
    // just before dispatch, as starting the CLI may take several seconds.
    const { reference } = await prepare()
    if (typeof id !== 'string' || typeof messageId !== 'string' || typeof text !== 'string')
      throw Error('INVALID_MESSAGE')
    return {
      label: reference ? this.manifest.name : undefined,
      resolve: async () => {
        const { reference, automatic, requested } = await prepare()
        return {
          reference,
          refs: requested,
          hook: this.library.capture(assistant, automatic, text.trim(), {
            engine: 'codex',
            conversation: id,
            message: messageId,
            title: '我的消息',
          }),
        }
      },
    }
  }
}
