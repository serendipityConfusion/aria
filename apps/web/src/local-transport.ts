// Dedicated worker. Never send model credentials to the Aria HTTP API, follow
// redirects, include browser cookies, or let the server choose a destination.
import { timedModelFetch } from '@aria/contracts/model-timeout'
import type { ModelDraft } from '@aria/contracts'

import { ModelResponseError, readModelResponse, responseFailure, type LocalRequest } from '@aria/ui/local-response'

self.onmessage = async (event: MessageEvent<{ profile: ModelDraft; request: LocalRequest }>) => {
  const { profile: p, request } = event.data
  const list = request.operation === 'list'
  const report = (status: number, data = '', done = true, stream = false) =>
    self.postMessage({ status, data, done, stream })
  try {
    if (p.format === 'codex') throw new SyntaxError()
    const anthropic = p.format === 'anthropic'
    const url = new URL(
      p.baseUrl.replace(/\/+$/, '') +
        (list
          ? '/models'
          : anthropic
            ? '/messages'
            : p.format === 'openai-responses'
              ? '/responses'
              : '/chat/completions'),
    )
    const headers: Record<string, string> = list ? {} : { 'content-type': 'application/json' }
    if (anthropic) {
      headers['anthropic-version'] = p.anthropicVersion || '2023-06-01'
      headers['anthropic-dangerous-direct-browser-access'] = 'true'
      if (p.apiKey) headers['x-api-key'] = p.apiKey.trim()
    } else if (p.apiKey) headers.authorization = 'Bearer ' + p.apiKey.trim()
    const send = timedModelFetch(fetch, list ? 15 : p.timeoutSeconds)
    const res = await send(url, {
      ...(list ? { method: 'GET' } : { method: 'POST', body: JSON.stringify({ ...request.body, model: p.model }) }),
      headers,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {})
      return report(res.status >= 400 ? res.status : 502)
    }
    await readModelResponse(
      res.body,
      !!res.headers.get('content-type')?.includes('text/event-stream'),
      list ? { format: p.format, baseUrl: p.baseUrl } : p.format,
      report,
    )
  } catch (error) {
    self.postMessage({ failure: error instanceof ModelResponseError ? error.failure : responseFailure(error) })
  }
}
