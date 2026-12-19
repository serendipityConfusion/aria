import type { FactInput, FactSource, FactSpec, FactValue } from '../contract/index.js'

// 技能事实校验。声明了 facts 的技能只接受声明过的字段并按类型校验；
// 未声明 facts 时只校验值的基本类型与来源。规则见插件规范 §1.3。

export const UNDECLARED_MAX_LENGTH = 4096
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/

export type FactCheck = { ok: true; value: FactValue } | { ok: false; detail: string }

function validDate(text: string): boolean {
  const m = DATE.exec(text)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(Date.UTC(y, mo - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
}

function validDatetime(text: string): boolean {
  return DATETIME.test(text) && validDate(text.slice(0, 10)) && !Number.isNaN(Date.parse(text))
}

function inRange(spec: FactSpec, n: number): string | null {
  if (spec.minimum !== undefined && n < spec.minimum) return `below minimum ${spec.minimum}`
  if (spec.maximum !== undefined && n > spec.maximum) return `above maximum ${spec.maximum}`
  return null
}

export function checkSource(source: FactSource): string | null {
  switch (source.kind) {
    case 'message':
      return Number.isSafeInteger(source.messageSeq) && source.messageSeq > 0 ? null : 'invalid messageSeq'
    case 'receipt':
      return typeof source.callId === 'string' && source.callId.length > 0 ? null : 'invalid callId'
    case 'card':
      return typeof source.actionId === 'string' && source.actionId.length > 0 ? null : 'invalid actionId'
    default:
      return 'unknown source kind'
  }
}

export function checkValue(spec: FactSpec | undefined, value: unknown): FactCheck {
  if (!spec) {
    if (typeof value === 'string') {
      return value.trim() && value.length <= UNDECLARED_MAX_LENGTH ? { ok: true, value } : { ok: false, detail: 'empty or too long' }
    }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return { ok: true, value }
    return { ok: false, detail: 'unsupported value type' }
  }
  const fail = (detail: string): FactCheck => ({ ok: false, detail: `${spec.id}: ${detail}` })
  switch (spec.type) {
    case 'string': {
      if (typeof value !== 'string' || !value.trim()) return fail('expected non-empty string')
      const max = spec.maxLength ?? UNDECLARED_MAX_LENGTH
      return value.length <= max ? { ok: true, value } : fail(`longer than ${max}`)
    }
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : fail('expected boolean')
    case 'integer':
    case 'duration': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fail('expected integer')
      if (spec.type === 'duration' && value < 0) return fail('duration must not be negative')
      const range = inRange(spec, value)
      return range ? fail(range) : { ok: true, value }
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fail('expected finite number')
      const range = inRange(spec, value)
      return range ? fail(range) : { ok: true, value }
    }
    case 'date':
      return typeof value === 'string' && validDate(value) ? { ok: true, value } : fail('expected YYYY-MM-DD')
    case 'datetime':
      return typeof value === 'string' && validDatetime(value) ? { ok: true, value } : fail('expected ISO 8601 with offset')
    case 'enum':
      return typeof value === 'string' && (spec.values ?? []).includes(value) ? { ok: true, value } : fail('not an allowed value')
    default:
      return fail('unknown fact type')
  }
}

/** 校验一批输入。声明了 specs 时拒绝未声明字段；同一批里字段不能重复。 */
export function checkFacts(specs: readonly FactSpec[] | undefined, inputs: readonly FactInput[]): string | null {
  if (inputs.length === 0) return 'no facts'
  const seen = new Set<string>()
  for (const input of inputs) {
    if (typeof input.field !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(input.field)) return 'invalid field id'
    if (seen.has(input.field)) return `duplicate field ${input.field}`
    seen.add(input.field)
    const spec = specs?.find(s => s.id === input.field)
    if (specs && !spec) return `undeclared field ${input.field}`
    const source = checkSource(input.source)
    if (source) return `${input.field}: ${source}`
    if (input.originalText !== undefined && (typeof input.originalText !== 'string' || input.originalText.length > 512)) {
      return `${input.field}: invalid originalText`
    }
    const value = checkValue(spec, input.value)
    if (!value.ok) return value.detail
  }
  return null
}

export function missingFacts(specs: readonly FactSpec[] | undefined, present: ReadonlySet<string>): string[] {
  return (specs ?? []).filter(s => s.required && !present.has(s.id)).map(s => s.id)
}
