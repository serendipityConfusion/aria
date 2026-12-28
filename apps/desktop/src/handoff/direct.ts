import type { HandoffDirectory } from '@aria/assistant-core'
import { owner, type Runtime } from '@aria/assistant-core'
import type { Scope } from '@aria/assistant-core/platform/scope'
import type { ConversationModelChange } from '@aria/contracts'
import type { Coordinator } from './coordinator.js'
import { currentChoice, type RecordData } from './store.js'

export function directTarget(runtime: Runtime) {
  return {
    create(
      assistantId: string,
      conversationId: string,
      change: ConversationModelChange,
      history?: { title?: string; archived?: boolean },
      commit?: (route: string) => Promise<void>,
      directory?: HandoffDirectory,
    ) {
      return runtime.createHandoffTarget({ ...owner, assistantId, conversationId }, change, history, commit, directory)
    },
    reselect(
      assistantId: string,
      conversationId: string,
      change: ConversationModelChange,
      commit: (route: string) => Promise<void>,
    ) {
      return runtime.reselectHandoffTarget({ ...owner, assistantId, conversationId }, change, commit)
    },
    async inspect(assistantId: string, conversationId: string) {
      try {
        const { conversationModel, fileScope } = await runtime.queries.snapshot({
          ...owner,
          assistantId,
          conversationId,
        })
        if (!conversationModel) throw Error('RESULT_UNKNOWN')
        return {
          ...conversationModel,
          directoryVersion: fileScope?.version ?? 0,
          ...(fileScope && { files: fileScope }),
        }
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
      .ports.resolve(r.assistant, currentChoice(r))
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
      const effort = r.status.effort
      if (r.first) {
        if (seq === r.first.seq) return
        r.text = ''
      } else {
        await verify(r, recipient)
        r.first = { seq, clientMessageId }
        delete r.status.awaitingMessage
        delete r.status.effort
        r.status.updatedAt = Math.max(Date.now(), r.status.updatedAt + 1)
      }
      await service().store.save(r)
      return effort
    },
    async context(scope: Scope, seq: number, recipient: string) {
      const r = await lookup(scope)
      if (!r?.text || seq !== r.first?.seq) return
      await verify(r, recipient)
      return r.text
    },
    async clear(scope: Scope) {
      await service().remove(scope.assistantId, scope.conversationId, 'direct')
    },
  }
}

// Only use the scope-checked, visible transcript. Historical tool and memory
// outputs may have been paraphrased later, so keep user quotes only in that case.
export function directSource(runtime: Runtime, hasReferences: (scope: Scope) => Promise<boolean>) {
  return async (assistantId: string, conversationId: string, queued = false) => {
    const scope = { ...owner, assistantId, conversationId }
    const view = await runtime.queries.snapshot(scope)
    const { task, messages, events } = view
    const stepLimit = !!task?.stepBudget?.continueId
    const running = task?.status === 'running'
    const tracking = running || queued
    if (
      task?.write ||
      task?.permission ||
      task?.fileChoices ||
      (task && !['running', 'completed', 'cancelled', 'failed', 'waiting_input'].includes(task.status))
    )
      throw Error('HANDOFF_BLOCKED')
    const restricted =
      !!view.fileReceipts?.length ||
      !!view.fileScope ||
      events.some((e) => /^(tool|permission|write|calendar|device|files?)\./.test(e.type)) ||
      (await hasReferences(scope))
    // Never preview the active turn. Terminal bookkeeping can change while
    // waiting, but a new answer, permission or tool operation invalidates consent.
    const cut = tracking ? messages.findLastIndex((m) => m.role === 'user') : messages.length
    if (cut < 0) throw Error('HANDOFF_BLOCKED')
    let turnId = ''
    const entries: import('@aria/contracts').CodexEntry[] = []
    for (const m of messages.slice(0, cut)) {
      if (m.role === 'user') turnId = String(m.seq)
      if (!turnId || (m.role !== 'user' && (restricted || m.role !== 'assistant'))) continue
      entries.push({
        id: String(m.seq),
        turnId,
        title: '',
        text: m.content,
        kind: m.role === 'user' ? 'user' : 'answer',
        status: 'completed',
        ...(m.personalRefs && { personalRefs: m.personalRefs }),
      })
    }
    const item = (await runtime.queries.list({ ...owner, assistantId })).find(
      (i) => i.conversationId === conversationId,
    )
    return {
      ...(item && { title: item.title, archived: !!item.archived }),
      entries,
      ...(view.fileScope && { directory: { conversationId, files: view.fileScope } }),
      directId: view.conversationModel?.id ?? null,
      running,
      truncated: false,
      stepLimit,
      stamp: JSON.stringify([
        item,
        view.conversationModel,
        view.fileScope,
        messages,
        restricted,
        tracking
          ? [
              task?.taskId,
              task?.skill,
              stepLimit,
              events.filter(
                (e) =>
                  !/^(?:task\.(?:completed|cancelled|failed)|turn\.ended|step\.(?:completed|failed))$/.test(e.type),
              ),
            ]
          : [view.lastEventSeq, task],
      ]),
    }
  }
}
