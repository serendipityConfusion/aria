import type { LocalImplementation } from '@aria/assistant-core/contracts/plugins'
import { endpoint, outbound } from '@aria/assistant-core/platform/outbound'
import { runLocalCli } from './local-cli.js'
import { runCodexCli } from './codex-cli.js'
import { runScript, runCodexJS } from '@aria/assistant-core/platform/script'

// A single fixed, public HTTPS GET. No cookies, credentials, model headers, redirects or inherited proxy.
export async function runPluginTool(
  impl: LocalImplementation,
  params: Record<string, unknown>,
  signal: AbortSignal,
  files?: Readonly<Record<string, string>>,
) {
  if (impl.kind === 'cli' && impl.program === 'trusted') throw Error('PLUGIN_CLI_FAILED')
  if (impl.kind === 'cli') return runLocalCli(impl.program, params, signal)
  if (impl.kind !== 'https') {
    if (impl.kind === 'script') return runScript(impl.source, params, signal)
    return /\.[cm]?js$/i.test(impl.path)
      ? runCodexJS(impl, params, signal, files)
      : runCodexCli(impl.path, impl.source, params, signal, files)
  }
  const target = endpoint(impl.url, [])
  for (const [key, value] of Object.entries(params)) target.url.searchParams.set(key, String(value))
  const client = outbound(target)
  try {
    const res = await client.transport(target.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      signal,
    })
    if (!res.ok || !res.body || !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel()
      throw Error('INVALID_OUTPUT')
    }
    let size = 0
    const chunks = []
    for await (const chunk of res.body) {
      if ((size += chunk.byteLength) > 65536) throw Error('INVALID_OUTPUT')
      chunks.push(chunk)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as Record<
      string,
      unknown
    >
  } finally {
    await client.close()
  }
}
