import { test, expect } from 'vitest'
import { policyFor, retryDelay } from './retry.js'

test('策略按字段合并并校验，默认 3 次额外尝试，尊重限流时间', () => {
  const defaults = policyFor({}, 'main', 'clock.now')
  expect(defaults).toEqual({ dispatchTimeoutMs: 5000, executionTimeoutMs: 30000, maxRetries: 3 })
  expect([1, 2, 3, 4].map((n) => retryDelay(defaults, n, 'TIMEOUT'))).toEqual([1000, 2000, 4000, null])
  expect(retryDelay(defaults, 1, 'RATE_LIMITED', 8000)).toBe(8000)
  expect(retryDelay(defaults, 1, 'INVALID_OUTPUT')).toBeNull()
  const custom = policyFor(
    {
      defaults: { maxRetries: 5, dispatchTimeoutMs: 70 },
      assistants: { main: { defaults: { executionTimeoutMs: 150 }, tools: { 'clock.now': { maxRetries: 0 } } } },
    },
    'main',
    'clock.now',
  )
  expect(custom).toEqual({ dispatchTimeoutMs: 70, executionTimeoutMs: 150, maxRetries: 0 })
  expect(retryDelay(custom, 1, 'TIMEOUT')).toBeNull()
  for (const cfg of [
    { maxRetries: 11 },
    { executionTimeoutMs: 0 },
    { maxRetries: '1' },
    { skipAudit: true },
    { dispatchTimeoutMs: -1 },
  ]) {
    expect(() => policyFor({ defaults: cfg }, 'main', 'clock.now')).toThrow()
  }
})
