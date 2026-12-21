import { owner, type Runtime } from '@aria/assistant-core'
import type { Scope } from '@aria/assistant-core/platform/scope'
import type { ConversationModelChange } from '@aria/contracts'
import type { Coordinator } from './coordinator.js'
import type { RecordData } from './store.js'

export function directTarget(runtime: Runtime) {
  return {
    create(assistantId: string, conversationId: string, change: ConversationModelChange) {
      return runtime.createHandoffTarget({ ...owner, assistantId, conversationId }, change)
    },
    async inspect(assistantId: string, conversationId: string) {
      try {
        const { conversationModel } = await runtime.queries.snapshot({ ...owner, assistantId, conversationId })
        if (!conversationModel) throw Error('RESULT_UNKNOWN')
        return conversationModel
      } catch (e) {
        if (e instanceof Error && e.message === 'NOT_FOUND') return null
        throw e
      }
    },
  }
}

export function directContext(service: () => Coordinator) {
  const lookup = ({ assistantId, conversationId }: Scope) =>
    service().store.find(assistantId, 'target_key', 'direct:' + conversationId)
  async function verify(r: RecordData, recipient: string) {
    const resolved = await service()
      .ports.resolve(r.assistant, r.input.to)
      .catch(() => null)
    if (r.route !== recipient || resolved?.stamp !== r.recipient) throw Error('STALE_REVISION')
    return resolved.draftVersion
  }
  return {
    async claimVersion(scope: Scope) {
      const r = await lookup(scope)
      if (r?.text && r.first && r.route) return verify(r, r.route)
    },
    async check(scope: Scope, change = false) {
      const r = await lookup(scope)
      if (r?.status.status === 'departing' || (change && r?.status.awaitingMessage)) throw Error('HANDOFF_LOCKED')
    },
    // Called within the transaction that appends the user message. Failed
    // validation, including a stale memory selection, rolls the binding back.
    async bind(scope: Scope, seq: number, clientMessageId: string, recipient: string) {
      const r = await lookup(scope)
      if (!r?.text) return
      if (r.status.status !== 'departed') throw Error('HANDOFF_LOCKED')
      if (r.first) {
        if (seq === r.first.seq) return
        r.text = ''
      } else {
        await verify(r, recipient)
        r.first = { seq, clientMessageId }
        delete r.status.awaitingMessage
      }
      await service().store.save(r)
    },
    async context(scope: Scope, seq: number, recipient: string) {
      const r = await lookup(scope)
      if (!r?.text || seq !== r.first?.seq) return
      await verify(r, recipient)
      return r.text
    },
    async clear(scope: Scope) {
      const r = await lookup(scope)
      if (!r) return
      if (r.status.status === 'departing') throw Error('HANDOFF_LOCKED')
      r.text = ''
      delete r.status.to
      delete r.status.awaitingMessage
      r.status.targetRemoved = true
      r.status.updatedAt = Date.now()
      await service().store.save(r)
    },
  }
}
