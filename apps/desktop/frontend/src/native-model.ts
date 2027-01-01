import type { LocalModelChunk, ModelDraft } from '@aria/contracts'
import {
  ModelResponseError,
  readModelResponse,
  responseFailure,
  type LocalFailure,
  type LocalRequest,
} from '@aria/ui/local-response'

type Frame = Omit<LocalModelChunk, 'ticket' | 'seq'>
type NativeEvent =
  | { kind: 'response'; status: number; stream: boolean; issue?: string }
  | { kind: 'data'; bytes: string }
  | { kind: 'end' }
type Core = {
  invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T>
  Channel: new <T>(callback: (message: T) => void) => object
}
const host = window as Window & {
  __TAURI__?: { core: Core }
}

const nativeFailures = new Set<LocalFailure>([
  'destination',
  'native-network',
  'native-channel',
  'native-response',
  'native-redirect',
  'native-busy',
  'native-denied',
  'timeout',
  'size',
  'format',
])

export async function nativeDirect(
  profile: ModelDraft,
  request: LocalRequest,
  signal: AbortSignal,
  consume: (frame: Frame) => Promise<void>,
) {
  const core = host.__TAURI__?.core
  const list = request.operation === 'list'
  if (!core) throw new ModelResponseError('native-channel')
  if (signal.aborted) throw signal.reason
  const id = crypto.randomUUID()
  const cancel = () => void core.invoke('cancel_model_http', { id }).catch(() => undefined)
  let input!: ReadableStreamDefaultController<Uint8Array>
  const bytes = new ReadableStream<Uint8Array>({
    start: (controller) => {
      input = controller
    },
  })
  let receiving = false
  let ended = false
  let finish!: () => void
  const channelEnded = new Promise<void>((resolve) => {
    finish = resolve
  })
  let channelError: unknown
  let status = 0
  let issue = ''
  let result: Promise<void> | undefined
  const fail = (error: unknown) => {
    if (!ended) {
      ended = true
      channelError = error
      input.error(error)
      finish()
    }
  }
  const abort = () => {
    cancel()
    fail(signal.reason)
  }
  const output = new core.Channel<NativeEvent>((event) => {
    if (ended) return
    if (event.kind === 'response') {
      status = event.status
      if (
        status === 400 &&
        event.issue &&
        ['MODEL_INPUT_LIMIT', 'MODEL_TOOL_HISTORY', 'MODEL_PARAMETER'].includes(event.issue)
      )
        issue = event.issue
      receiving = status >= 200 && status < 300
      if (receiving) {
        result = readModelResponse(
          bytes,
          event.stream,
          list ? { format: profile.format, baseUrl: profile.baseUrl } : profile.format,
          (status, data, done, stream) => {
            if (signal.aborted) throw signal.reason
            return consume({ status, data, done, stream })
          },
        )
        result = result.catch((error: unknown) => {
          if (error instanceof ModelResponseError) throw error
          throw new ModelResponseError(responseFailure(error))
        })
        void result.catch(cancel)
      }
    } else if (event.kind === 'data' && receiving) {
      input.enqueue(Uint8Array.from(atob(event.bytes), (char) => char.charCodeAt(0)))
    } else if (event.kind === 'end') {
      ended = true
      input.close()
      finish()
    }
  })
  signal.addEventListener('abort', abort, { once: true })
  const { baseUrl, format, model, apiKey, anthropicVersion } = profile
  try {
    await core.invoke<void>('model_http', {
      id,
      profile: {
        baseUrl,
        format,
        model,
        apiKey,
        anthropicVersion,
        timeoutSeconds: profile.timeoutSeconds,
        operation: request.operation,
      },
      body: list ? {} : request.body,
      output,
    })
    // The command reply can arrive before the channel's final callback.
    const deadline = setTimeout(() => fail(new ModelResponseError('native-channel')), 2500)
    try {
      await channelEnded
    } finally {
      clearTimeout(deadline)
    }
    if (signal.aborted) throw signal.reason
    if (channelError) throw channelError
    if (result) await result
    else if (!status) throw new ModelResponseError('native-channel')
  } catch (error) {
    fail(error)
    if (signal.aborted) throw signal.reason
    if (result) {
      try {
        await result
      } catch (parserError) {
        if (error === 'cancelled' || typeof error !== 'string') error = parserError
      }
    }
    if (error instanceof ModelResponseError) throw error
    throw new ModelResponseError(
      typeof error === 'string' && nativeFailures.has(error as LocalFailure)
        ? (error as LocalFailure)
        : error instanceof SyntaxError
          ? responseFailure(error)
          : 'native-channel',
    )
  } finally {
    signal.removeEventListener('abort', abort)
  }
  // A rejected HTTP response is not a transport failure. Preserve the caller's status-specific error.
  if (!result) await consume({ status, data: issue, done: true, stream: false })
}
