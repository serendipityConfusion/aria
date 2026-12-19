import { fingerprint } from '@aria/assistant-core/platform/hash'
import { isScope, sameScope } from '@aria/assistant-core/platform/scope'
import type { AgentCommands, AgentQueries } from '@aria/assistant-core/contracts/agent'
import type { BotBinding, BotChannel, BotMessage, BotPeer, BotUpdate } from '../contract/index.js'
import type { TimelineEvent } from '@aria/contracts'

function visible(e: TimelineEvent, messages: Map<number, string>): BotUpdate | undefined {
  const seq = e.seq
  switch (e.type) {
    case 'message.created': {
      const text = messages.get(Number(e.data.messageSeq))
      if (e.data.role === 'assistant' && text) return { seq, kind: 'message', text }
      break
    }
    case 'write.prepared':
    case 'permission.requested':
      return { seq, kind: 'web', text: '请返回 Aria 网页核对并确认本次操作。' }
    case 'write.reconciling':
      return { seq, kind: 'web', text: '操作结果待核对，请返回 Aria 网页查看，勿重复提交。' }
    case 'device.waiting':
      return { seq, kind: 'wait', text: '正在等待个人电脑连接。' }
    case 'task.cancelled':
      return { seq, kind: 'wait', text: '本次任务已取消。' }
    case 'task.failed':
      return { seq, kind: 'error', text: '本次任务未完成，请返回网页查看详情。' }
    case 'task.waiting_input':
      if (e.data.reason) return { seq, kind: 'web', text: '还需要你的操作，请返回网页查看。' }
  }
}
export class BotAdapter implements BotChannel {
  constructor(
    private commands: Pick<AgentCommands, 'submit'>,
    private queries: Pick<AgentQueries, 'snapshot' | 'subscribe'>,
    private resolve: BotBinding,
  ) {}
  private async binding(peer: BotPeer) {
    if (!peer || ![peer.platform, peer.chat, peer.user].every(valid)) throw Error('FORBIDDEN')
    const scope = await this.resolve(peer)
    if (!isScope(scope)) throw Error('FORBIDDEN')
    return scope
  }
  async receive(peer: BotPeer, message: BotMessage) {
    const scope = await this.binding(peer)
    if (
      !message ||
      !valid(message.messageId) ||
      typeof message.text !== 'string' ||
      Object.keys(message).some((k) => k !== 'messageId' && k !== 'text')
    )
      throw Error('INVALID_MESSAGE')
    const id = 'bot:' + fingerprint([peer.platform, peer.user, peer.chat, message.messageId])
    await this.commands.submit(scope, id, message.text)
  }
  async *updates(peer: BotPeer, after: number, signal: AbortSignal): AsyncGenerator<BotUpdate, void> {
    if (!Number.isSafeInteger(after) || after < 0) throw Error('INVALID_MESSAGE')
    const scope = await this.binding(peer)
    const verify = async () => {
      if (!sameScope(scope, await this.binding(peer))) throw Error('FORBIDDEN')
    }
    // 先订阅再回放，合并刷新通知，用持久化事件序号去重。
    let changed = true
    let wake: (() => void) | undefined
    const notify = () => {
      changed = true
      wake?.()
    }
    const unsubscribe = this.queries.subscribe(scope, notify)
    signal.addEventListener('abort', notify)
    try {
      while (!signal.aborted) {
        await verify()
        if (signal.aborted) return
        if (!changed)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        if (signal.aborted) return
        changed = false
        const snapshot = await this.queries.snapshot(scope)
        if (after > snapshot.lastEventSeq) throw Error('EVENT_GAP')
        const messages = new Map(snapshot.messages.filter((m) => m.role === 'assistant').map((m) => [m.seq, m.content]))
        for (const e of snapshot.events) {
          if (e.seq <= after) continue
          after = e.seq
          const update = visible(e, messages)
          if (update) {
            await verify()
            if (signal.aborted) return
            yield update
          }
        }
      }
    } finally {
      unsubscribe()
      signal.removeEventListener('abort', notify)
    }
  }
}
function valid(s: string) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= 256 && !s.includes('\0')
}
