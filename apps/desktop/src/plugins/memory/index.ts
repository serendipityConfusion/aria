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
  ) {
    this.library = new PersonalLibrary(db, key)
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
  async request({ assistant, url, method, body }: WorkspaceRequest) {
    const lib = this.library
    return this.active(assistant, async () => {
      switch (method + ' ' + url) {
        case 'GET personal':
          return lib.list(assistant)
        case 'POST personal':
          return lib.change(assistant, body)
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
      return { stamp: lib.stamp(assistant), policy: await lib.policy(assistant), items: await lib.list(assistant) }
    })
  }
  // Keep the existing on-disk turn bindings and wire format for 0.2.26/27.
  clear(scope: Scope) {
    return this.library.clear(scope)
  }
  bind(scope: Scope, seq: number, recipient: string, selection: unknown) {
    if (selection === undefined) return this.clear(scope)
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
    const prepare = () => this.active(assistant, () => this.library.prepare(assistant, selection))
    // Reject stale selections before accepting a message. Re-resolve by version
    // just before dispatch, as starting the CLI may take several seconds.
    const { reference } = await prepare()
    if (typeof id !== 'string' || typeof messageId !== 'string' || typeof text !== 'string')
      throw Error('INVALID_MESSAGE')
    return {
      label: reference ? this.manifest.name : undefined,
      resolve: async () => {
        const { reference, automatic } = await prepare()
        return {
          reference,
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
