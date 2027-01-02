import type { ModelDraft, ModelFormat, ReasoningCapabilities } from '@aria/contracts'
import { advertisedReasoning } from '@aria/contracts/reasoning'

export type LocalRequest = { operation: 'chat'; body: Record<string, unknown> } | { operation: 'list' }

export function modelName(value: unknown) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value)) return ''
  const name = value.trim()
  return name.length <= 160 ? name : ''
}

function parseGatewayJSON(raw: string) {
  const value = JSON.parse(raw)
  if (String(value?.Code) === '10001' && typeof value.Message === 'string' && /api[ _-]?key/i.test(value.Message))
    throw new ModelResponseError('gateway-auth')
  return value
}

type ModelListSource = Pick<ModelDraft, 'format' | 'baseUrl'>
export type ListedModel = { id: string; provider?: ReasoningCapabilities }
function cleanList(raw: string, source: ModelListSource) {
  const result = parseGatewayJSON(raw)
  if (!Array.isArray(result?.data) || result.error) throw new ModelResponseError('model-list')
  const ids = new Map<string, ListedModel>()
  for (const item of result.data) {
    const id = modelName(item?.id)
    if (!id || ids.get(id)?.provider) continue
    const provider = advertisedReasoning(item, source.format, source.baseUrl)
    ids.set(id, { id, ...(provider && { provider }) })
    if (ids.size > 4096) throw new ModelResponseError('size')
  }
  if (!ids.size) throw new ModelResponseError('model-list')
  return JSON.stringify([...ids.values()])
}

export type LocalFailure =
  | 'gateway-auth'
  | 'model-list'
  | 'provider'
  | 'format'
  | 'responses-format'
  | 'web-page'
  | 'anthropic-format'
  | 'network'
  | 'timeout'
  | 'size'
  | 'destination'
  | 'native-network'
  | 'native-channel'
  | 'native-response'
  | 'native-redirect'
  | 'native-busy'
  | 'native-denied'
const providerError = new Error('provider')
const responsesFormatError = new Error('responses-format')
const webPageError = new Error('web-page')
const anthropicFormatError = new Error('anthropic-format')

// The model name, gateway metadata, and error payloads do not belong in Aria.
// Preserve only response fields that the provider parsers consume.
function clean(raw: string, format: ModelFormat) {
  if (raw.trimStart().startsWith('<')) throw webPageError
  const value = parseGatewayJSON(raw)
  if (!value || typeof value !== 'object') throw new SyntaxError()
  if (value.error || value.type === 'error') throw providerError
  if (format === 'codex') throw new SyntaxError()
  if (format === 'openai-responses') return cleanResponses(value)
  const anthropic = format === 'anthropic'
  if (!anthropic && !Array.isArray(value.choices)) {
    if (
      'output' in value ||
      'output_text' in value ||
      (typeof value.type === 'string' && value.type.startsWith('response.'))
    )
      throw responsesFormatError
    if (Array.isArray(value.content)) throw anthropicFormatError
    throw new SyntaxError()
  }
  if (!anthropic) {
    const { choices, usage } = value
    // Some compatible providers attach opaque thought signatures to tool
    // calls. Only the call identity, function and argument fragments are used.
    const call = (item: Record<string, any>) => {
      if (!item || typeof item !== 'object') throw new SyntaxError()
      const { id, index, type, function: fn } = item
      return { id, index, type, function: fn && { name: fn.name, arguments: fn.arguments } }
    }
    const part = (v: Record<string, unknown> | null) => {
      if (!v || typeof v !== 'object') return v
      const { content, tool_calls, function_call, refusal, reasoning_content, reasoning } = v
      if (tool_calls != null && !Array.isArray(tool_calls)) throw new SyntaxError()
      return {
        content: typeof content === 'string' ? content : null,
        tool_calls: tool_calls?.map(call),
        function_call: function_call ? true : undefined,
        refusal: refusal ? true : undefined,
        ...(typeof reasoning_content === 'string' && { reasoning_content }),
        ...(typeof reasoning === 'string' && { reasoning }),
      }
    }
    return JSON.stringify({
      choices: choices.map(
        (choice: Record<string, any>) =>
          choice && {
            index: choice.index,
            finish_reason: choice.finish_reason,
            message: part(choice.message),
            delta: part(choice.delta),
          },
      ),
      usage: usage && { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens },
    })
  }
  const { type, message, usage, index, delta, content_block, content, stop_reason } = value
  const counts = (u?: Record<string, unknown>) => u && { input_tokens: u.input_tokens, output_tokens: u.output_tokens }
  const block = (part?: Record<string, unknown>) => {
    if (!part) return
    const { type } = part
    if (type === 'thinking' || type === 'thinking_delta')
      return { type, thinking: typeof part.thinking === 'string' ? part.thinking : undefined }
    if (type === 'tool_use') return { type, id: part.id, name: part.name, input: part.input }
    if (type === 'input_json_delta') return { type, partial_json: part.partial_json }
    if (type === 'text' || type === 'text_delta') return { type, text: part.text }
    return { type, stop_reason: part.stop_reason }
  }
  return JSON.stringify({
    type,
    message: message && { usage: counts(message.usage) },
    usage: counts(usage),
    index,
    delta: block(delta),
    content_block: block(content_block),
    content: Array.isArray(content) ? content.map(block) : content,
    stop_reason,
  })
}
// Only explicit display summaries may cross the relay. Drop raw reasoning,
// encrypted payloads, response IDs, echoed input and gateway metadata.
function cleanResponses(value: Record<string, any>): string {
  const outputItem = (item: Record<string, any>) => {
    if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
      const summary = item.summary.flatMap((part) =>
        part?.type === 'summary_text' && typeof part.text === 'string'
          ? [{ type: 'summary_text', text: part.text }]
          : [],
      )
      return summary.length ? { type: 'reasoning', summary } : undefined
    }
    if (item?.type === 'function_call') {
      const { type, id, call_id, name, arguments: args, status } = item
      if (
        typeof name !== 'string' ||
        typeof call_id !== 'string' ||
        typeof args !== 'string' ||
        args.length > 256 * 1024 ||
        (id !== undefined && typeof id !== 'string') ||
        (status !== undefined && typeof status !== 'string')
      )
        throw new SyntaxError()
      return { type, id, call_id, name, arguments: args, status }
    }
    if (item?.type === 'message') {
      return {
        type: 'message',
        content: Array.isArray(item.content)
          ? item.content.flatMap((part) =>
              part?.type === 'output_text' && typeof part.text === 'string'
                ? [{ type: 'output_text', text: part.text }]
                : [],
            )
          : [],
      }
    }
  }
  const output = (result: Record<string, any>) => {
    if (!result || !Array.isArray(result.output)) throw new SyntaxError()
    const { status, usage } = result
    return {
      status: typeof status === 'string' ? status : undefined,
      usage: usage && {
        input_tokens: Number.isSafeInteger(usage.input_tokens) ? usage.input_tokens : undefined,
        output_tokens: Number.isSafeInteger(usage.output_tokens) ? usage.output_tokens : undefined,
      },
      output: result.output.map(outputItem).filter(Boolean),
    }
  }
  const { type } = value
  switch (type) {
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_summary_text.done': {
      const key = type.endsWith('.delta') ? 'delta' : 'text'
      if (typeof value[key] !== 'string') return ''
      return JSON.stringify({
        type,
        [key]: value[key],
        output_index: Number.isSafeInteger(value.output_index) ? value.output_index : 0,
        summary_index: Number.isSafeInteger(value.summary_index) ? value.summary_index : 0,
      })
    }
    case 'response.completed':
      return JSON.stringify({ type, response: output(value.response) })
    case 'response.failed':
      throw providerError
    case 'response.incomplete':
      return JSON.stringify({ type })
    case 'response.output_item.added':
      if (value.item?.type !== 'function_call') return ''
      return JSON.stringify({ type, item: outputItem(value.item) })
    case 'response.function_call_arguments.delta':
      if (typeof value.item_id !== 'string' || typeof value.delta !== 'string') throw new SyntaxError()
      return JSON.stringify({ type, item_id: value.item_id, delta: value.delta })
    default:
      if (Array.isArray(value.output)) return JSON.stringify(output(value))
      if (Array.isArray(value.choices) || Array.isArray(value.content)) throw new SyntaxError()
      if (typeof type === 'string' && type.startsWith('response.')) return ''
      throw new SyntaxError()
  }
}

function cleanEvent(event: string, format: ModelFormat) {
  const data = event
    .split(/\r\n|\n|\r/)
    .filter((s) => s.startsWith('data:'))
    .map((s) => s.slice(5).trimStart())
    .join('\n')
  if (!data) return ''
  if (data === '[DONE]') return format === 'openai-responses' ? '' : 'data: [DONE]\n\n'
  const safe = clean(data, format)
  return safe ? 'data: ' + safe + '\n\n' : ''
}
export function responseFailure(error: unknown): LocalFailure {
  if (error === providerError) return 'provider'
  if (error === responsesFormatError) return 'responses-format'
  if (error === webPageError) return 'web-page'
  if (error === anthropicFormatError) return 'anthropic-format'
  if (error instanceof SyntaxError) return 'format'
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout'
  return 'network'
}

export async function readModelResponse(
  body: ReadableStream<Uint8Array>,
  stream: boolean,
  format: ModelFormat | ModelListSource,
  report: (status: number, data: string, done: boolean, stream: boolean) => void | Promise<void>,
) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let total = 0,
    buffer = '',
    pending = '',
    last = 0
  // Bound frame size and avoid a separate POST for each streamed token.
  for (;;) {
    const { done, value } = await reader.read()
    if (value) {
      total += value.length
      pending += value
    }
    if (total > 4 * 1024 * 1024) throw new ModelResponseError('size')
    if (typeof format !== 'string') {
      if (!done) continue
      return await report(200, cleanList(pending, format), true, false)
    }
    if (stream) {
      const events = pending.split(/\r\n\r\n|\n\n|\r\r/)
      pending = done ? '' : events.pop()!
      for (const event of events) buffer += cleanEvent(event, format)
    } else if (done) buffer = clean(pending, format)
    else continue
    while (buffer.length > 16000) {
      const end = /[\uD800-\uDBFF]/.test(buffer[15999]!) ? 15999 : 16000
      await report(200, buffer.slice(0, end), false, stream)
      buffer = buffer.slice(end)
    }
    if (done) return await report(200, buffer, true, stream)
    // Filtered reasoning and SSE keep-alives still count as activity. Send
    // an empty frame occasionally without exposing any discarded content.
    if (stream && value && Date.now() - last > (buffer ? 65 : 500)) {
      await report(200, buffer, false, true)
      buffer = ''
      last = Date.now()
    }
  }
}

export class ModelResponseError extends Error {
  constructor(public readonly failure: LocalFailure) {
    super(failure)
  }
}
