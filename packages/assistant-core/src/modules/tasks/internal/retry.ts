import type { ReadPolicy } from '../contract/index.js'
const defaults: ReadPolicy = { dispatchTimeoutMs: 5000, executionTimeoutMs: 30000, maxRetries: 3 }

function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => (allowed ? !allowed.includes(k) : !/^[a-z][a-z0-9_.-]{0,63}$/.test(k)))
  )
    throw Error('INVALID_TOOL_POLICY')
  return value as Record<string, unknown>
}
function fields(value: unknown) {
  const obj = record(value, Object.keys(defaults))
  for (const [key, n] of Object.entries(obj)) {
    if (
      typeof n !== 'number' ||
      !Number.isSafeInteger(n) ||
      (key === 'maxRetries' ? n < 0 || n > 10 : n <= 0 || n > 3600000)
    )
      throw Error('INVALID_TOOL_POLICY')
  }
  return obj as Partial<ReadPolicy>
}
// 逐字段覆盖。即使策略暂未匹配当前助手，也要在启动时验证。
export function policyFor(raw: unknown, assistant: string, id: string): ReadPolicy {
  const root = record(raw, ['defaults', 'assistants'])
  const result = {
    ...defaults,
    ...(id === 'shell.read' || id === 'shell.scratch' ? { executionTimeoutMs: 120000, maxRetries: 0 } : {}),
    ...('defaults' in root ? fields(root.defaults) : {}),
  }
  for (const [name, config] of Object.entries(record('assistants' in root ? root.assistants : {}))) {
    const a = record(config, ['defaults', 'tools'])
    const overrides = 'defaults' in a ? fields(a.defaults) : {}
    if (name === assistant) Object.assign(result, overrides)
    for (const [tool, v] of Object.entries(record('tools' in a ? a.tools : {}))) {
      const override = fields(v)
      if (name === assistant && tool === id) Object.assign(result, override)
    }
  }
  return result
}
export function retryDelay(policy: ReadPolicy, attempt: number, code: string, retryAfterMs = 0) {
  if (
    attempt > policy.maxRetries ||
    !['TIMEOUT', 'NETWORK', 'RATE_LIMITED', 'UNAVAILABLE', 'INTERRUPTED'].includes(code)
  )
    return null
  return Math.max(Math.min(30000, 1000 * 2 ** (attempt - 1)), retryAfterMs)
}
