import { randomUUID } from 'node:crypto'

export interface Clock {
  now(): Date
}

export const systemClock: Clock = { now: () => new Date() }

/** 测试用可控时钟。 */
export function manualClock(start = '2026-12-13T02:00:00.000Z') {
  let current = new Date(start).getTime()
  return {
    now: () => new Date(current),
    advance(ms: number) {
      current += ms
    },
  }
}

export interface IdGenerator {
  next(prefix: string): string
}

export const randomIds: IdGenerator = { next: prefix => `${prefix}_${randomUUID()}` }

/** 测试用递增 ID，便于断言。 */
export function sequentialIds(): IdGenerator {
  const counters = new Map<string, number>()
  return {
    next(prefix) {
      const n = (counters.get(prefix) ?? 0) + 1
      counters.set(prefix, n)
      return `${prefix}_${n}`
    },
  }
}
