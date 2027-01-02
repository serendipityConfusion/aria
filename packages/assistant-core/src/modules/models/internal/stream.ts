import { Stream } from '@anthropic-ai/sdk/core/streaming'
import type Anthropic from '@anthropic-ai/sdk'
import type OpenAI from 'openai'
import type { ReasoningBuffer } from './trace.js'

export type Usage = { prompt_tokens: number; completion_tokens: number }
export type Report = (usage: Partial<Usage>) => void
function valid(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2147483647
}
export function report(record: Report | undefined, input: unknown, output: unknown) {
  if (valid(input) || valid(output))
    record?.({ ...(valid(input) && { prompt_tokens: input }), ...(valid(output) && { completion_tokens: output }) })
}
export function validUsage(input: unknown, output: unknown): Usage | undefined {
  return valid(input) && valid(output) ? { prompt_tokens: input, completion_tokens: output } : undefined
}
type Preview = (text: string) => void
// Only fixed categories may enter failure records. Never log response text or arguments.
export class InvalidResponse extends Error {
  constructor(
    readonly issue: 'stream' | 'truncated' | 'multiple' | 'missing' | 'arguments' | 'action' | 'format' | 'filtered',
  ) {
    super('INVALID_RESPONSE')
  }
}
function invalid(issue: InvalidResponse['issue'] = 'stream'): never {
  throw new InvalidResponse(issue)
}

// Only the first string in {"text":"…"} of a reserved answer action is public.
// Decode complete JSON escapes once, keeping split escapes and surrogate pairs pending.
class Arguments {
  raw = ''
  private start = 0
  private text = ''
  private done = false
  constructor(private preview: Preview) {}
  add(part: string, name: string) {
    if (typeof part !== 'string' || this.raw.length + part.length > 256 * 1024) invalid()
    this.raw += part
    if (this.done || (name !== 'aria_finish' && name !== 'aria_ask')) return
    if (!this.start) {
      const prefix = /^\s*\{\s*"text"\s*:\s*"/.exec(this.raw)
      if (!prefix) return
      this.start = prefix[0].length
    }
    let i = this.start
    while (i < this.raw.length) {
      if (this.raw[i] === '"') {
        this.done = true
        break
      }
      if (this.raw[i] === '\\') {
        const size = this.raw[i + 1] === 'u' ? 6 : 2
        if (i + size > this.raw.length) break
        i += size
      } else i++
    }
    if (i === this.start) return
    try {
      this.text += JSON.parse('"' + this.raw.slice(this.start, i) + '"')
    } catch {
      invalid()
    }
    this.start = i
    if (this.text.includes('\0') || this.text.length > (name === 'aria_ask' ? 4000 : 32000)) invalid()
    if (this.text && this.text.isWellFormed()) this.preview(this.text)
  }
}

// The SDK's raw SSE decoder handles UTF-8, split lines and multi-line events. Neither
// provider's reasoning blocks, free text nor ordinary tool arguments enter the preview.
export async function readDecision(
  response: Response,
  format: 'openai' | 'anthropic',
  preview: Preview,
  signal: AbortSignal,
  acceptText = false,
  record?: Report,
  trace?: ReasoningBuffer,
) {
  let content = ''
  let hasCall = false
  let end: string | null = null
  if (!response.body) invalid()
  const args = new Arguments(preview)
  const extra = new Map<number, { name: string; id: string; args: string }>()
  let total = 0
  let name = '',
    id = '',
    block: number | undefined,
    closed = false,
    finished = false,
    stopped = false
  let input: number | undefined, output: number | undefined
  const bounded = new Response(response.body.pipeThrough(new TransformStream(), { signal }))
  for await (const event of Stream.rawEvents(bounded)) {
    signal.throwIfAborted()
    if (!event.data || event.event === 'ping') continue
    if (event.event === 'error') throw Error('UNAVAILABLE')
    if (format === 'openai' && event.data === '[DONE]') break
    let value
    try {
      value = JSON.parse(event.data)
    } catch {
      invalid()
    }
    if (!value || typeof value !== 'object') invalid()
    if (value.error) throw Error('UNAVAILABLE')
    if (format === 'openai') {
      const chunk = value as OpenAI.ChatCompletionChunk
      if (chunk.usage) {
        input = chunk.usage.prompt_tokens
        output = chunk.usage.completion_tokens
        report(record, input, output)
      }
      if (!Array.isArray(chunk.choices)) invalid()
      if (!chunk.choices.length && chunk.usage) continue
      const choice = chunk.choices[0]
      if (finished || chunk.choices.length !== 1 || !choice || choice.index !== 0) invalid()
      trace?.chat(choice.delta)
      if (acceptText && choice.delta?.content != null) {
        if (typeof choice.delta.content !== 'string' || content.length + choice.delta.content.length > 32000)
          invalid('format')
        content += choice.delta.content
      }
      if (choice.delta?.function_call || choice.delta?.refusal) hasCall = true
      for (const call of choice.delta?.tool_calls ?? []) {
        hasCall = true
        // Providers may interleave the arguments of several independent calls.
        const part = call.function?.arguments ?? ''
        if (typeof part !== 'string' || (total += part.length) > 256 * 1024) invalid()
        if (call.index > 0) {
          if (!Number.isSafeInteger(call.index) || call.index >= 128 || (call.type && call.type !== 'function'))
            invalid('multiple')
          const item = extra.get(call.index) ?? { name: '', id: '', args: '' }
          if (call.id && item.id && item.id !== call.id) invalid()
          if (call.function?.name && item.name && item.name !== call.function.name) invalid()
          item.id ||= call.id ?? ''
          item.name ||= call.function?.name ?? ''
          item.args += part
          extra.set(call.index, item)
          continue
        }
        if (call.index !== 0 || (call.type && call.type !== 'function')) invalid()
        if (call.id) {
          if (id && id !== call.id) invalid()
          id = call.id
        }
        if (call.function?.name) {
          if (name && name !== call.function.name) invalid()
          name = call.function.name
        }
        if (call.function?.arguments) args.add(call.function.arguments, name)
      }
      if (choice.finish_reason) {
        // A usage-only chunk can follow the final choice, including on truncation.
        end = choice.finish_reason
        finished = true
      }
    } else {
      const chunk = value as Anthropic.RawMessageStreamEvent
      if (chunk.type === 'content_block_start' && chunk.content_block.type === 'thinking')
        trace?.add(chunk.content_block.thinking, true)
      if (chunk.type === 'content_block_delta' && chunk.delta.type === 'thinking_delta')
        trace?.add(chunk.delta.thinking)
      if (chunk.type === 'message_start') {
        input = chunk.message.usage?.input_tokens
        report(record, input, undefined)
      }
      if (chunk.type === 'content_block_start' && chunk.content_block.type === 'tool_use') {
        if (block !== undefined) invalid('multiple')
        if (finished) invalid()
        block = chunk.index
        id = chunk.content_block.id
        name = chunk.content_block.name
      }
      if (chunk.type === 'content_block_delta' && chunk.delta.type === 'input_json_delta') {
        if (block === undefined || chunk.index !== block || closed) invalid()
        args.add(chunk.delta.partial_json, name)
      }
      if (chunk.type === 'content_block_stop' && chunk.index === block) closed = true
      if (chunk.type === 'message_delta') {
        output = chunk.usage?.output_tokens
        report(record, input, output)
        if (chunk.delta.stop_reason) {
          if (!closed || chunk.delta.stop_reason !== 'tool_use') invalid()
          finished = true
        }
      }
      if (chunk.type === 'message_stop') {
        stopped = true
        break
      }
    }
  }
  signal.throwIfAborted()
  if (format === 'openai' && finished && end !== 'tool_calls') {
    if (end === 'length') invalid('truncated')
    if (end === 'content_filter') invalid('filtered')
    if (end !== 'stop' || !acceptText || hasCall || !content.trim() || !content.isWellFormed()) invalid('missing')
    name = 'aria_finish'
    args.raw = JSON.stringify({ text: content })
  }
  const parallel = Array.from({ length: extra.size }, (_, i) => {
    const item = extra.get(i + 1)
    if (!item || !item.name || !name) invalid('multiple')
    return item
  })
  if (!finished || !name || (format === 'anthropic' && !stopped)) invalid()
  const usage = validUsage(input, output)
  return { name, id, args: args.raw, usage, parallel }
}

export async function readResponses(
  response: Response,
  signal: AbortSignal,
  preview?: Preview,
  record?: Report,
  trace?: ReasoningBuffer,
): Promise<OpenAI.Responses.Response> {
  if (!response.body) invalid()
  const bounded = new Response(response.body.pipeThrough(new TransformStream(), { signal }))
  let chosen: { id: string; name: string; args: Arguments } | undefined
  let completed: OpenAI.Responses.Response | undefined
  for await (const event of Stream.rawEvents(bounded)) {
    signal.throwIfAborted()
    if (!event.data || event.data === '[DONE]') continue
    let chunk: OpenAI.Responses.ResponseStreamEvent
    try {
      chunk = JSON.parse(event.data)
    } catch {
      invalid()
    }
    if (!chunk || typeof chunk !== 'object') invalid()
    if (
      chunk.type === 'response.failed' ||
      chunk.type === 'response.incomplete' ||
      chunk.type === 'response.completed'
    ) {
      report(record, chunk.response?.usage?.input_tokens, chunk.response?.usage?.output_tokens)
    }
    switch (chunk.type) {
      case 'response.reasoning_summary_text.delta':
        trace?.summaryDelta(chunk.delta, chunk.output_index, chunk.summary_index)
        break
      case 'response.reasoning_summary_text.done':
        trace?.summaryDelta(chunk.text, chunk.output_index, chunk.summary_index, true)
        break
      case 'error':
      case 'response.failed':
        throw Error('UNAVAILABLE')
      case 'response.incomplete':
        return invalid('truncated')
      case 'response.completed':
        if (completed || !chunk.response) invalid()
        completed = chunk.response
        break
      case 'response.output_item.added':
        if (preview && chunk.item?.type === 'function_call') {
          if (chosen) invalid()
          chosen = { id: chunk.item.id!, name: chunk.item.name, args: new Arguments(preview) }
        }
        break
      case 'response.function_call_arguments.delta':
        if (chosen?.id && chunk.item_id === chosen.id) chosen.args.add(chunk.delta, chosen.name)
        break
    }
  }
  signal.throwIfAborted()
  return completed ?? invalid()
}
