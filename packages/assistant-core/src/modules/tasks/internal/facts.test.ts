import { describe, expect, it } from 'vitest'
import type { FactSpec } from '../contract/index.js'
import { checkFacts, checkValue, missingFacts } from './facts.js'
import { stableStringify } from '../../../platform/hash.js'

const specs: FactSpec[] = [
  { id: 'date', type: 'date', required: true, relativeTime: true, description: '日期' },
  { id: 'duration', type: 'duration', unit: 'minute', required: true, minimum: 5, maximum: 480, description: '时长' },
  { id: 'title', type: 'string', maxLength: 10, description: '标题' },
  { id: 'tone', type: 'enum', values: ['neutral', 'polite'], description: '语气' },
  { id: 'start', type: 'datetime', description: '开始' },
]
const msg = (messageSeq: number) => ({ kind: 'message' as const, messageSeq })
const spec = (id: string) => specs.find(s => s.id === id)

describe('facts', () => {
  it('按声明的类型、单位和范围校验', () => {
    expect(checkValue(spec('duration'), 60)).toEqual({ ok: true, value: 60 })
    expect(checkValue(spec('duration'), 1).ok).toBe(false)
    expect(checkValue(spec('duration'), 60.5).ok).toBe(false)
    expect(checkValue(spec('duration'), '60').ok).toBe(false)
    expect(checkValue(spec('date'), '2026-12-14').ok).toBe(true)
    expect(checkValue(spec('date'), '2026-02-30').ok).toBe(false)
    expect(checkValue(spec('start'), '2026-12-14T14:00:00+08:00').ok).toBe(true)
    expect(checkValue(spec('start'), '2026-12-14T14:00:00').ok).toBe(false)
    expect(checkValue(spec('tone'), 'polite').ok).toBe(true)
    expect(checkValue(spec('tone'), 'rude').ok).toBe(false)
    expect(checkValue(spec('title'), '一二三四五六七八九十十').ok).toBe(false)
  })

  it('未声明 facts 时只校验基本类型', () => {
    expect(checkValue(undefined, '任意文字').ok).toBe(true)
    expect(checkValue(undefined, 3).ok).toBe(true)
    expect(checkValue(undefined, '   ').ok).toBe(false)
    expect(checkValue(undefined, { nested: true }).ok).toBe(false)
    expect(checkValue(undefined, Number.NaN).ok).toBe(false)
  })

  it('拒绝未声明字段、重复字段和无效来源', () => {
    expect(checkFacts(specs, [{ field: 'duration', value: 60, source: msg(3) }])).toBeNull()
    expect(checkFacts(specs, [{ field: 'color', value: 'red', source: msg(3) }])).toMatch(/undeclared/)
    expect(checkFacts(undefined, [{ field: 'color', value: 'red', source: msg(3) }])).toBeNull()
    expect(checkFacts(specs, [
      { field: 'title', value: 'a', source: msg(1) },
      { field: 'title', value: 'b', source: msg(2) },
    ])).toMatch(/duplicate/)
    expect(checkFacts(specs, [{ field: 'title', value: 'a', source: msg(0) }])).toMatch(/messageSeq/)
    expect(checkFacts(specs, [])).toBe('no facts')
  })

  it('列出缺少的必填事实', () => {
    expect(missingFacts(specs, new Set(['date']))).toEqual(['duration'])
    expect(missingFacts(undefined, new Set())).toEqual([])
  })

  it('稳定序列化与键序无关', () => {
    expect(stableStringify({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe(stableStringify({ a: [2, { d: 3 }], b: 1 }))
  })
})
