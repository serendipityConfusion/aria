import type { DirectModel } from '@aria/ui/host'
import { ModelResponseError, type LocalFailure } from '@aria/ui/local-response'

export const browserDirect: DirectModel = (profile, request, signal, consume) => {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./local-transport.ts', import.meta.url), { type: 'module' })
    const stop = () => {
      clearTimeout(timer)
      worker.terminate()
      signal.removeEventListener('abort', cancel)
    }
    const fail = (error: unknown) => {
      stop()
      reject(error)
    }
    const cancel = () => fail(new DOMException('Cancelled', 'AbortError'))
    const timer = setTimeout(() => fail(new ModelResponseError('timeout')), 44000)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = () => fail(new ModelResponseError('network'))
    let chain = Promise.resolve()
    worker.onmessage = ({ data }: MessageEvent<Parameters<typeof consume>[0] | { failure: LocalFailure }>) => {
      chain = chain.then(async () => {
        if (signal.aborted) return
        // Only response frames cross the Aria API boundary.
        if ('failure' in data) throw new ModelResponseError(data.failure)
        await consume(data)
        if (data.done) {
          stop()
          resolve()
        }
      })
      void chain.catch(fail)
    }
    worker.postMessage({ profile, request })
  })
}
