import type { LocalImplementation } from '@aria/assistant-core/contracts/plugins'
import { endpoint, outbound } from '@aria/assistant-core/platform/outbound'
import { runCodexCli } from './codex-cli.js'
import { runScript, runCodexJS } from '@aria/assistant-core/platform/script'

import type { PluginRunner } from '@aria/assistant-core/contracts/tools'

// A single fixed, public HTTPS GET. No cookies, credentials, model headers, redirects or inherited proxy.
const https: PluginRunner = async (impl, params, signal) => {
  if (impl.kind !== 'https') throw Error('INVALID_INPUT')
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

const script: PluginRunner = async (impl, params, signal) => {
  if (impl.kind !== 'script') throw Error('INVALID_INPUT')
  return runScript(impl.source, params, signal)
}
const codex: PluginRunner = async (impl, params, signal, files) => {
  if (impl.kind !== 'codex') throw Error('INVALID_INPUT')
  return /\.[cm]?js$/i.test(impl.path)
    ? runCodexJS(impl, params, signal, files)
    : runCodexCli(impl.path, impl.source, params, signal, files)
}

export const packageRunners = new Map<LocalImplementation['kind'], PluginRunner>([
  ['https', https],
  ['script', script],
  ['codex', codex],
])
export function dispatcher(runners: ReadonlyMap<LocalImplementation['kind'], PluginRunner>): PluginRunner {
  return async (impl, ...args) => {
    const execute = runners.get(impl.kind)
    if (!execute) throw Error('EXTERNAL_TOOL_FAILED')
    return execute(impl, ...args)
  }
}
export const runPluginTool = dispatcher(packageRunners)
