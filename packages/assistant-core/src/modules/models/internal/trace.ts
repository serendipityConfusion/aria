import type { ModelTraceDetail } from '@aria/contracts'
import { hiddenTraceText, publicReasoning, traceText, traceTextLimit } from '@aria/contracts/trace-text'
import type { Reply } from './provider.js'

// A fresh buffer belongs to one request attempt. It is never passed to the
// preview, the agent, a subsequent model request or an error report.
export class ReasoningBuffer {
  private text = ''
  private kind: 'summary' | 'text' = 'text'
  private part = ''
  private partStart = 0
  private separate = false

  add(value: unknown, separate = false) {
    // Anthropic can start a new thinking block with an empty string.
    this.separate ||= separate
    if (typeof value !== 'string' || !value) return
    // Leave room to catch credential markers split across the display limit.
    const room = traceTextLimit + 512 - this.text.length
    if (room <= 0) return
    this.text += (this.separate && this.text ? '\n\n' : '') + value.slice(0, room)
    this.separate = false
  }

  chat(message: unknown) {
    if (!message || typeof message !== 'object') return
    const { reasoning_content, reasoning } = message as Record<string, unknown>
    this.add(typeof reasoning_content === 'string' && reasoning_content ? reasoning_content : reasoning)
  }

  summaryDelta(value: unknown, output: number, index: number, done = false) {
    if (typeof value !== 'string' || !value) return
    this.kind = 'summary'
    const key = output + ':' + index
    if (key !== this.part) this.partStart = this.text.length
    if (done) this.text = this.text.slice(0, this.partStart)
    this.add(value, done || this.part !== key)
    this.part = key
  }

  // The final Responses summary supersedes its deltas. Do not inspect
  // reasoning_text, content, signatures or encrypted_content.
  summaries(output: readonly { type: string; summary?: { type: string; text: string }[] }[]) {
    let replaced = false
    for (const item of output) {
      if (item?.type !== 'reasoning' || !Array.isArray(item.summary)) continue
      for (const part of item.summary) {
        if (part?.type !== 'summary_text' || typeof part.text !== 'string' || !part.text.trim()) continue
        if (!replaced) this.text = ''
        replaced = true
        this.kind = 'summary'
        this.add(part.text, true)
      }
    }
  }

  detail(reply: Reply): ModelTraceDetail | null {
    const reasoning = publicReasoning(this.text, this.kind)
    let output: ModelTraceDetail['output']
    if (reply.kind === 'intent') {
      const words = reply.keywords.map((word) => word.replaceAll('\0', '').toWellFormed())
      const keywords = traceText(words.join(' ')) === hiddenTraceText ? [hiddenTraceText] : words.map(traceText)
      output = { kind: 'intent', relation: reply.relation, keywords }
    } else if (reply.kind === 'selection') {
      output = { kind: 'selection', indices: reply.indices }
    } else if (reply.kind === 'call') {
      output = { kind: 'call', tools: [reply, ...(reply.parallel ?? [])].map((call) => traceText(call.toolId)) }
    }
    return reasoning || output ? { ...(reasoning && { reasoning }), ...(output && { output }) } : null
  }
}
