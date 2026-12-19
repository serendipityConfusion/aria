import type { LocalModelChunk, ModelDraft } from '@aria/contracts'
import {
  ModelResponseError,
  readModelResponse,
  responseFailure,
  type LocalFailure,
  type LocalRequest,
} from './local-response'

type Frame = Omit<LocalModelChunk, 'ticket' | 'seq'>
type NativeEvent =
  { kind: 'response'; status: number; stream: boolean } | { kind: 'data'; bytes: string } | { kind: 'end' }
type Core = {
  invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T>
  Channel: new <T>(callback: (message: T) => void) => object
}
const host = window as Window & {
  __ARIA_NATIVE_MODEL__?: boolean
  __ARIA_NATIVE_MODEL_LIST__?: boolean
  __ARIA_NATIVE_CODEX__?: boolean
  __TAURI__?: { core: Core }
}
export const nativeModel = host.__ARIA_NATIVE_MODEL__ === true
export const nativeCodex = nativeModel && host.__ARIA_NATIVE_CODEX__ === true

const nativeFailures = new Set<LocalFailure>([
  'destination',
  'native-network',
  'native-redirect',
  'native-busy',
  'native-denied',
  'codex-missing',
  'codex-protocol',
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
  if (list && !host.__ARIA_NATIVE_MODEL_LIST__) throw Error('获取模型列表需要 Aria Mac 0.1.15 或更高版本。')
  if (!core) throw new ModelResponseError('native-network')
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
      receiving = status >= 200 && status < 300
      if (receiving) {
        result = readModelResponse(
          bytes,
          event.stream,
          list ? 'models' : profile.format,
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
      profile: { baseUrl, format, model, apiKey, anthropicVersion, operation: request.operation },
      body: list ? {} : request.body,
      output,
    })
    // The command reply can arrive before the channel's final callback.
    const deadline = setTimeout(() => fail(new ModelResponseError('native-network')), 2500)
    try {
      await channelEnded
    } finally {
      clearTimeout(deadline)
    }
    if (signal.aborted) throw signal.reason
    if (channelError) throw channelError
    if (result) await result
    else if (status) await consume({ status, data: '', done: true, stream: false })
    else throw new ModelResponseError('native-network')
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
          : 'native-network',
    )
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
