import { EventEmitter } from 'node:events'
import type { AnswerPreview } from '@aria/contracts'
import type { Scope } from '../../../platform/scope.js'

const key = (s: Scope) => JSON.stringify([s.userId, s.assistantId, s.conversationId])

// A single replaceable preview per conversation. No message/event sequence is
// allocated until the model response has passed validation and the step commits.
export class Previews {
  private bus = new EventEmitter()
  private active = new Map<string, { stepId: string; preview?: AnswerPreview }>()
  subscribe(scope: Scope, notify: (value: AnswerPreview | null) => void) {
    const id = key(scope)
    this.bus.on(id, notify)
    const current = this.active.get(id)?.preview
    if (current) notify(current)
    return () => {
      this.bus.off(id, notify)
    }
  }
  begin(scope: Scope, stepId: string, taskId: string, messageSeq: number, signal: AbortSignal) {
    const id = key(scope)
    const entry: { stepId: string; preview?: AnswerPreview } = { stepId }
    this.active.set(id, entry)
    return (text: string) => {
      if (signal.aborted || this.active.get(id) !== entry) return
      if (text) entry.preview = { stepId, taskId, messageSeq, text }
      else delete entry.preview
      this.bus.emit(id, entry.preview ?? null)
    }
  }
  clear(scope: Scope, stepId?: string) {
    const id = key(scope)
    const entry = this.active.get(id)
    if (!entry || (stepId && entry.stepId !== stepId)) return
    this.active.delete(id)
    if (entry.preview) this.bus.emit(id, null)
  }
}
