export const defaultTimeoutSeconds = 180
export const maxTimeoutSeconds = 1800
export function validTimeout(value) {
  return Number.isInteger(value) && value >= 1 && value <= maxTimeoutSeconds
}

// One deadline for JSON. SSE earns another idle interval for every nonempty chunk,
// including reasoning and keep-alive events that never reach the visible preview.
export function timedModelFetch(transport, seconds = defaultTimeoutSeconds) {
  if (!validTimeout(seconds)) throw Error('INVALID_MODEL_TIMEOUT')
  return async (url, init) => {
    const deadline = new AbortController()
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal
    let timer
    const reset = () => {
      clearTimeout(timer)
      timer = setTimeout(() => deadline.abort(new DOMException('TIMEOUT', 'TimeoutError')), seconds * 1000)
    }
    reset()
    try {
      const response = await transport(url, { ...init, signal })
      if (!response.body) {
        clearTimeout(timer)
        return response
      }
      const stream = response.headers.get('content-type')?.includes('text/event-stream')
      const pipe = new TransformStream({
        transform(chunk, controller) {
          if (stream && chunk.byteLength) reset()
          controller.enqueue(chunk)
        },
      })
      const clear = () => clearTimeout(timer)
      void response.body.pipeTo(pipe.writable, { signal }).then(clear, clear)
      return new Response(pipe.readable, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } catch (error) {
      clearTimeout(timer)
      throw signal.aborted ? signal.reason : error
    }
  }
}
