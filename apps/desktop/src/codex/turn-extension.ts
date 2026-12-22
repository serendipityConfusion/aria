import type { ReplyHook } from '@aria/assistant-core/contracts/plugins'
import { clip, type Transcript } from './events.js'
import type { Frame } from './rpc.js'

export interface CodexTurnExtension {
  label: string | undefined
  verify?(
    client: import('./rpc.js').CodexRpc,
    native: import('./rpc.js').NativeCodex,
    gateways: import('./gateway.js').Gateways,
    provider: string,
    model: string,
  ): Promise<void>
  resolve(): Promise<{
    handoff?: string
    refs?: import('@aria/contracts').PersonalRef[]
    reference: string | undefined
    hook: ReplyHook | undefined
  }>
}

// Only the root assistant's final answer is eligible. Keep filtering the
// stream even after cancellation so private reply metadata never renders.
export class ReplyStream {
  private partial = { id: '', text: '' }
  private answer = ''
  private cancelled = false
  constructor(private hook: ReplyHook) {}
  project(state: Transcript, method: string, p: Frame['params']) {
    if (method !== 'item/agentMessage/delta' && p.item?.type !== 'agentMessage') return
    const id = p.turnId + ':' + (p.item?.id ?? p.itemId)
    const entry = state.entries.find((e) => e.id === id)
    if (entry?.kind !== 'answer' && entry?.kind !== 'commentary') return
    const prior = this.partial.id === id ? this.partial.text : ''
    const raw = method === 'item/agentMessage/delta' ? clip(prior + p.delta) : clip(p.item.text || prior || entry.text)
    const complete = method === 'item/completed'
    entry.text = this.hook.visible(raw, !complete)
    this.partial = complete ? { id: '', text: '' } : { id, text: raw }
    if (complete && entry.kind === 'answer') this.answer = raw
  }
  cancel() {
    this.cancelled = true
  }
  async save() {
    if (!this.cancelled && this.answer) await this.hook.save(this.answer)
  }
}
