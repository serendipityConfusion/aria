import { isDeepStrictEqual } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { runScript } from '@aria/assistant-core/platform/script'
import { spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import { z } from 'zod'
import type { ExtensionConfig, ExtensionTool } from '@aria/contracts'

const text = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}]+$/u)
const config = z.strictObject({
  name: text,
  kind: z.enum(['stdio', 'mcp', 'cli', 'get', 'post', 'script', 'skill']),
  target: z.string().max(24000),
  args: z
    .array(
      z
        .string()
        .max(2048)
        .regex(/^[^\x00\r\n]*$/),
    )
    .max(40),
  keywords: z.array(text).max(24),
  instructions: z.string().max(16000),
  schema: z.record(z.string(), z.unknown()),
})
const path = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
export function parseConfig(raw: unknown): ExtensionConfig {
  const c = config.parse(raw)
  if (['get', 'post', 'mcp'].includes(c.kind)) {
    const u = new URL(c.target)
    if (
      (u.protocol !== 'https:' &&
        !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      c.target.length > 1024
    )
      throw Error('URL')
    c.target = u.href
  } else if (c.kind === 'skill') {
    if (!c.instructions.trim()) throw Error('SKILL')
  } else if (!c.target.trim() || (c.kind !== 'script' && !/^(?:\/[^\x00\r\n]+|[a-zA-Z0-9_.+-]+)$/.test(c.target)))
    throw Error('COMMAND')
  return c
}
export function secretsFor(c: ExtensionConfig, value: unknown) {
  const s = z
    .record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
      z
        .string()
        .min(1)
        .max(4096)
        .regex(/^[^\r\n\x00]+$/),
    )
    .parse(value)
  if (
    Object.keys(s).length > 20 ||
    Object.keys(s).some((k) =>
      ['cli', 'stdio'].includes(c.kind)
        ? /^(PATH|HOME|NODE_OPTIONS|LD_.*|DYLD_.*|__PROTO__|CONSTRUCTOR)$/i.test(k)
        : !['mcp', 'get', 'post'].includes(c.kind) || k !== 'token',
    )
  )
    throw Error('SECRET')
  return s
}
// Restrict schemas before compiling them in the core validator.
export function inputSchema(raw: unknown, level = 0): Record<string, unknown> {
  if (level > 6 || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('SCHEMA')
  const s = raw as Record<string, unknown>
  if (
    level &&
    Array.isArray(s.anyOf) &&
    !s.$ref &&
    !s.oneOf &&
    !s.allOf &&
    s.anyOf.length >= 1 &&
    s.anyOf.length <= 8
  ) {
    return {
      anyOf: s.anyOf.map((v) => inputSchema(v, level + 1)),
      ...(typeof s.description === 'string' && { description: s.description.slice(0, 512) }),
    }
  }
  const type = s.type ?? (level === 0 ? 'object' : undefined)
  if (
    typeof type !== 'string' ||
    !['object', 'string', 'boolean', 'integer', 'number', 'array', 'null'].includes(type) ||
    (!level && type !== 'object') ||
    s.$ref ||
    s.oneOf ||
    s.anyOf ||
    s.allOf
  )
    throw Error('SCHEMA')
  const result: Record<string, unknown> = { type }
  if (typeof s.description === 'string') result.description = s.description.slice(0, 512)
  for (const k of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (
      typeof s[k] === 'number' &&
      Number.isFinite(s[k]) &&
      ((['integer', 'number'].includes(type) && ['minimum', 'maximum'].includes(k)) ||
        (Number.isSafeInteger(s[k]) &&
          s[k] >= 0 &&
          ((type === 'array' && k.endsWith('Items')) || (type === 'string' && k.endsWith('Length')))))
    )
      result[k] = s[k]
  }
  if (type === 'object') {
    const props = Object.entries(
      z.record(z.string().regex(/^[a-zA-Z_][\w.-]{0,79}$/), z.unknown()).parse(s.properties ?? {}),
    )
    if (props.length > 64 || props.some(([k]) => ['__proto__', 'constructor', 'prototype'].includes(k)))
      throw Error('SCHEMA')
    result.properties = Object.fromEntries(props.map(([k, v]) => [k, inputSchema(v, level + 1)]))
    const required = z.array(z.string()).parse(s.required ?? [])
    if (required.some((k) => !Object.hasOwn(result.properties as object, k))) throw Error('SCHEMA')
    result.required = [...new Set(required)]
    result.additionalProperties = false
  } else if (type === 'array') result.items = inputSchema(s.items, level + 1)
  else if (s.enum)
    result.enum = [
      ...new Set(
        z
          .array(z.union([z.string(), z.number(), z.boolean()]))
          .min(1)
          .max(100)
          .parse(s.enum),
      ),
    ]
  return result
}
type Secrets = Record<string, string>
function headers(s: Secrets): Record<string, string> {
  return s.token ? { authorization: 'Bearer ' + s.token } : {}
}
async function session<T>(c: ExtensionConfig, s: Secrets, signal: AbortSignal, fn: (client: Client) => Promise<T>) {
  signal.throwIfAborted()
  const client = new Client({ name: 'Aria', version: '1.0.0' })
  const transport =
    c.kind === 'stdio'
      ? new StdioClientTransport({
          command: c.target,
          args: c.args,
          env: { PATH: path, ...s },
          cwd: '/',
          stderr: 'ignore',
          maxBufferSize: 1024 * 1024,
        })
      : new StreamableHTTPClientTransport(new URL(c.target), {
          requestInit: { headers: headers(s), redirect: 'error' },
          fetch: (url, init) => {
            if (String(url) !== c.target) throw Error('ORIGIN')
            return fetch(url, {
              ...init,
              redirect: 'error',
              signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
            })
          },
        })
  const stop = () => {
    void client.close().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    await client.connect(transport, { signal, timeout: 10000 })
    return await fn(client)
  } finally {
    signal.removeEventListener('abort', stop)
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId && !signal.aborted)
      await transport.terminateSession().catch(() => {})
    await client.close().catch(() => {})
  }
}
export async function discover(c: ExtensionConfig, s: Secrets, signal: AbortSignal): Promise<ExtensionTool[]> {
  if (c.kind === 'skill') return []
  if (c.kind !== 'stdio' && c.kind !== 'mcp') {
    if (c.kind === 'cli') {
      const bins = c.target.startsWith('/') ? [c.target] : path.split(':').map((p) => p + '/' + c.target)
      await Promise.any(
        bins.map(async (p) => {
          if (!(await stat(p)).isFile()) throw Error('COMMAND')
          await access(p, constants.X_OK)
        }),
      )
    }
    return [{ name: 'run', description: c.name, schema: inputSchema(c.schema) }]
  }
  return session(c, s, signal, (client) => catalog(client, signal))
}
async function catalog(client: Client, signal: AbortSignal) {
  const tools: ExtensionTool[] = []
  let cursor: string | undefined
  for (let i = 0; i < 16; i++) {
    const page = await client.listTools(cursor ? { cursor } : {}, { signal })
    for (const t of page.tools) {
      if (!/^[\w.-]{1,128}$/.test(t.name) || tools.some((x) => x.name === t.name) || tools.length >= 128)
        throw Error('TOOLS')
      tools.push({
        name: t.name,
        description: (t.description || t.name).slice(0, 512),
        schema: inputSchema(t.inputSchema),
      })
    }
    cursor = page.nextCursor
    if (!cursor) {
      if (!tools.length) throw Error('EMPTY')
      return tools
    }
  }
  throw Error('LIMIT')
}
function cli(c: ExtensionConfig, s: Secrets, params: object, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(c.target, c.args, {
      cwd: '/',
      env: { PATH: path, ...s },
      signal,
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    child.on('error', reject)
    child.stdout.on('data', (b: Buffer) => {
      if ((bytes += b.length) > 60000) {
        child.kill('SIGKILL')
        reject(Error('LIMIT'))
      } else chunks.push(b)
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify(params) + '\n')
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString()) : reject(Error('EXIT'))))
  })
}
export async function invoke(
  c: ExtensionConfig,
  s: Secrets,
  t: ExtensionTool,
  params: Record<string, unknown>,
  signal: AbortSignal,
  active: () => boolean = () => true,
) {
  signal.throwIfAborted()
  if (!active()) throw Error('TOOL_CHANGED')
  if (c.kind === 'script') return runScript(c.target, params, signal)
  if (c.kind === 'cli') return { stdout: await cli(c, s, params, signal) }
  if (c.kind === 'get' || c.kind === 'post') {
    const u = new URL(c.target)
    if (c.kind === 'get')
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v))
    const response = await fetch(u, {
      signal,
      redirect: 'error',
      headers: { ...headers(s), 'content-type': 'application/json' },
      ...(c.kind === 'post' ? { method: 'POST', body: JSON.stringify(params) } : {}),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('HTTP')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const part of response.body) {
      if ((size += part.byteLength) > 60000) throw Error('LIMIT')
      chunks.push(part)
    }
    return { result: JSON.parse(Buffer.concat(chunks).toString()) as unknown }
  }
  if (c.kind !== 'stdio' && c.kind !== 'mcp') throw Error('INVALID')
  return session(c, s, signal, async (client) => {
    const current = (await catalog(client, signal)).find((x) => x.name === t.name)
    if (!active() || !isDeepStrictEqual(current, t)) throw Error('TOOL_CHANGED')
    const result = await client.callTool({ name: t.name, arguments: params }, undefined, { signal })
    if (result.isError) throw Error('TOOL')
    return { result: result.structuredContent ?? result.content }
  })
}
