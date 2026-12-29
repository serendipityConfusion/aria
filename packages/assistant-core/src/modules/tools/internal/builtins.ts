import { Ajv2020 } from 'ajv/dist/2020.js'
import { fingerprint } from '../../../platform/hash.js'
import type { ToolDecl } from '../../plugins/contract/index.js'
import type { ReadPolicy, ReadOutcome } from '../../tasks/contract/index.js'

const cities: Record<string, [string, number, number]> = {
  北京: ['Asia/Shanghai', 39.9, 116.41],
  上海: ['Asia/Shanghai', 31.23, 121.47],
  广州: ['Asia/Shanghai', 23.13, 113.26],
  深圳: ['Asia/Shanghai', 22.54, 114.06],
  香港: ['Asia/Hong_Kong', 22.32, 114.17],
  东京: ['Asia/Tokyo', 35.68, 139.69],
  新加坡: ['Asia/Singapore', 1.35, 103.82],
  伦敦: ['Europe/London', 51.51, -0.13],
  巴黎: ['Europe/Paris', 48.86, 2.35],
  纽约: ['America/New_York', 40.71, -74.01],
  洛杉矶: ['America/Los_Angeles', 34.05, -118.24],
  悉尼: ['Australia/Sydney', -33.87, 151.21],
  柏林: ['Europe/Berlin', 52.52, 13.41],
  多伦多: ['America/Toronto', 43.65, -79.38],
  迪拜: ['Asia/Dubai', 25.2, 55.27],
}
export function safePath(name: string) {
  return (
    name.length > 0 &&
    [...name].length <= 512 &&
    name.isWellFormed() &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(name) &&
    name.split('/').every((part) => part.length > 0 && !part.startsWith('.'))
  )
}
type Params = Record<string, unknown>
type Handler = {
  validate: (params: unknown) => boolean
  output: (value: unknown) => boolean
  invoke?: (input: Params, signal: AbortSignal, files?: Readonly<Record<string, string>>) => Promise<ReadOutcome>
  prepare?: typeof prepare
  run?: (input: ReturnType<typeof prepare>, signal: AbortSignal) => Promise<ReadOutcome>
}
function prepare(params: Params) {
  const city = String(params.city)
  const [zone, latitude, longitude] = cities[city]!
  return { city, zone, latitude, longitude }
}
function condition(code: number) {
  if (code === 0) return '晴'
  if ([1, 2, 3].includes(code)) return '多云或阴'
  if ([45, 48].includes(code)) return '雾'
  if ([71, 73, 75, 77, 85, 86].includes(code)) return '雪'
  if ([95, 96, 99].includes(code)) return '雷暴'
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return '雨'
  return '未知'
}
const forecast = 'api.open-meteo.com'
async function weather(
  transport: typeof fetch,
  { city, latitude, longitude }: ReturnType<typeof prepare>,
  signal: AbortSignal,
): Promise<ReadOutcome> {
  const url = new URL('https://' + forecast + '/v1/forecast')
  url.search = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    current: 'temperature_2m,weather_code',
    timezone: 'auto',
  }).toString()
  const res = await transport(url, { signal, redirect: 'error', credentials: 'omit' })
  if (!res.ok) {
    await res.body?.cancel()
    if (res.status === 429) {
      const value = res.headers.get('retry-after') ?? ''
      const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
      if (ms > 86400000) return { code: 'RETRY_LIMIT' }
      return { code: 'RATE_LIMITED', retryAfterMs: ms > 0 ? ms : 0 }
    }
    return {
      code:
        res.status >= 500
          ? 'UNAVAILABLE'
          : res.status === 401 || res.status === 403
            ? 'PERMISSION_DENIED'
            : 'INVALID_INPUT',
    }
  }
  const reader = res.body?.getReader()
  if (!reader) return { code: 'INVALID_OUTPUT' }
  let bytes = 0
  const chunks: Uint8Array[] = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > 65536) {
      await reader.cancel()
      return { code: 'INVALID_OUTPUT' }
    }
    chunks.push(value)
  }
  let current
  try {
    current = JSON.parse(Buffer.concat(chunks).toString()).current
  } catch {
    return { code: 'INVALID_OUTPUT' }
  }
  if (
    typeof current?.time !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(current.time) ||
    !Number.isInteger(current.weather_code)
  )
    return { code: 'INVALID_OUTPUT' }
  return {
    code: 'OK',
    data: { city, time: current.time, temperature: current.temperature_2m, condition: condition(current.weather_code) },
  }
}

// 内置工具按固定契约核对。只有本机运行端注入受限的插件执行器。
export function builtinRegistry(
  transport: typeof fetch = fetch,
  runPluginTool?: import('../contract/index.js').PluginRunner,
) {
  const cache = new Map<string, Handler>()
  function resolve(decl: ToolDecl, version: string): Handler | undefined {
    const { target, effect, permission, id, egress, longRunning, ...schema } = decl
    if (effect !== 'read' || longRunning) return
    if (id === 'skill.reference' && decl.references && !decl.implementation) {
      const files = decl.references
      const size = 4000
      return {
        validate(value) {
          const p = value as Params
          return (
            !!p &&
            typeof p.path === 'string' &&
            Object.hasOwn(files, p.path) &&
            Object.keys(p).every((k) => k === 'path' || k === 'page') &&
            (p.page === undefined ||
              (typeof p.page === 'number' &&
                Number.isSafeInteger(p.page) &&
                p.page > 0 &&
                (p.page === 1 || (p.page - 1) * size < [...files[p.path]!].length)))
          )
        },
        async invoke({ path, page = 1 }) {
          const chars = [...files[String(path)]!]
          const end = Number(page) * size
          return {
            code: 'OK',
            data: {
              text: chars.slice(end - size, end).join(''),
              ...(end < chars.length ? { next: Number(page) + 1 } : {}),
            },
          }
        },
        output(value) {
          return typeof (value as Params)?.text === 'string'
        },
      }
    }
    const impl = decl.implementation
    if (impl) {
      if (!runPluginTool || target !== 'server' || permission !== id) return
      const key = fingerprint(decl)
      const saved = cache.get(key)
      if (saved) return saved
      const ajv = new Ajv2020({ strict: true, ownProperties: true })
      const valid = ajv.compile(decl.inputSchema)
      const output = ajv.compile(decl.outputSchema)
      const handler: Handler = {
        validate: (value) =>
          valid(value) && Buffer.byteLength(JSON.stringify(value)) <= (impl.kind === 'https' ? 2048 : 16384),
        output: (value) => output(value) && Buffer.byteLength(JSON.stringify(value)) <= 65536,
        invoke: async (params, signal, files) => {
          try {
            const data = await runPluginTool(impl, params, signal, files)
            return { code: 'OK', data }
          } catch {
            return {
              code:
                impl.kind === 'shell'
                  ? 'PLUGIN_SHELL_FAILED'
                  : impl.kind !== 'https'
                    ? 'PLUGIN_SCRIPT_FAILED'
                    : 'EXTERNAL_TOOL_FAILED',
            }
          }
        },
      }
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(key, handler)
      return handler
    }
    const filePlugin = id === 'files.search' || id === 'files.read'
    const checkPath = (name: string) => safePath(name) && (filePlugin || name.endsWith('.md'))
    if (id === 'reports.search' || id === 'files.search') {
      if (
        version !== (filePlugin ? '1.0.0' : '1.1.0') ||
        target !== 'device' ||
        permission !== 'file.search' ||
        egress.kind !== 'none' ||
        fingerprint(schema) !==
          (filePlugin
            ? '60412c90d84f3b3b6ccae3dbb215b14ad526c024d41388f24693258de11ce87e'
            : '7bf2c3e99fe3de2be7c2818939653b54b40341c4dcf36b091f1357ac87d327f6')
      )
        return
      if (!cache.has(id)) {
        const ajv = new Ajv2020({ strict: true, ownProperties: true })
        const output = ajv.compile<{ files: { path: string }[] }>(schema.outputSchema)
        cache.set(id, {
          validate: ajv.compile(schema.inputSchema),
          output: (v) =>
            output(v) &&
            v.files.every((f) => checkPath(f.path)) &&
            new Set(v.files.map((f) => f.path)).size === v.files.length,
        })
      }
      return cache.get(id)
    }
    if (version !== '1.0.0' && !(id === 'reports.read' && version === '1.1.0')) return
    if (id === 'reports.read' || id === 'files.read') {
      if (
        target !== 'device' ||
        permission !== 'file.read' ||
        egress.kind !== 'none' ||
        fingerprint(schema) !==
          (filePlugin
            ? '103f9f038c39c46780ca47b4f917a69668fb9c09bdde2cba5603dc8072d7f204'
            : 'a6bf9188424cb358b1a3369d2f99a7b8236d2a1ea3c249f72bf7f54650e3efb0')
      )
        return
      if (!cache.has(id)) {
        const ajv = new Ajv2020({ strict: true, ownProperties: true })
        const validate = ajv.compile<{ relativePath: string }>(schema.inputSchema)
        cache.set(id, {
          validate: (value) => validate(value) && checkPath(value.relativePath),
          output: ajv.compile(schema.outputSchema),
        })
      }
      return cache.get(id)
    }
    if (target !== 'server' || permission !== id) return
    const digest = fingerprint(schema)
    if (id === 'clock.now') {
      if (digest !== '66460311b33394cb3b4c93e766b254d92de99f619fb7500798770001a1ceab56' || egress.kind !== 'none')
        return
    } else if (id === 'weather.query') {
      if (
        digest !== '2050c2efd257918ea170b22267747d64747a791f9d0ab4fb2860a1552968eb48' ||
        egress.kind !== 'third_party' ||
        egress.hosts.length !== 1 ||
        egress.hosts[0] !== forecast
      )
        return
    } else return
    if (!cache.has(id)) {
      const ajv = new Ajv2020({ strict: true, ownProperties: true })
      cache.set(id, {
        validate: ajv.compile(schema.inputSchema),
        output: ajv.compile(schema.outputSchema),
        prepare,
        run:
          id === 'clock.now'
            ? async ({ city, zone }) => ({
                code: 'OK',
                data: {
                  city,
                  zone,
                  time: new Intl.DateTimeFormat('sv-SE', {
                    dateStyle: 'short',
                    timeStyle: 'medium',
                    timeZone: zone,
                  }).format(new Date()),
                },
              })
            : (input, signal) => weather(transport, input, signal),
      })
    }
    return cache.get(id)
  }
  return { resolve }
}
export type Registry = ReturnType<typeof builtinRegistry>

// 只读执行器必须支持 AbortSignal。在它真正退出后才将超时交给 Tasks 判定是否重试。
export async function execute(
  handler: Handler,
  params: Params,
  policy: ReadPolicy,
  signal: AbortSignal,
  dispatchedAt = Date.now(),
  files?: Readonly<Record<string, string>>,
): Promise<ReadOutcome> {
  if (!handler.validate(params)) return { code: 'INVALID_INPUT' }
  if (Date.now() - dispatchedAt >= policy.dispatchTimeoutMs) return { code: 'TIMEOUT', phase: 'dispatch' }
  if (signal.aborted) return { code: 'CANCELLED' }
  const start = Date.now()
  const deadline = AbortSignal.timeout(policy.executionTimeoutMs)
  let result: ReadOutcome
  try {
    const combined = AbortSignal.any([signal, deadline])
    if (handler.invoke) result = await handler.invoke(params, combined, files)
    else if (handler.prepare && handler.run) result = await handler.run(handler.prepare(params), combined)
    else return { code: 'INVALID_INPUT' }
  } catch {
    result = { code: 'NETWORK' }
  }
  if (signal.aborted) return { code: 'CANCELLED' }
  if (deadline.aborted || Date.now() - start >= policy.executionTimeoutMs)
    return { code: 'TIMEOUT', phase: 'execution' }
  if (result.code === 'OK' && !handler.output(result.data)) return { code: 'INVALID_OUTPUT' }
  return result
}
