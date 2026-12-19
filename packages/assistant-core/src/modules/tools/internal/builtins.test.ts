import { expect, test } from 'vitest'
import { readPlugin } from '../../plugins/internal/manifest.js'
import { builtinRegistry, execute } from './builtins.js'

test('天气执行器只发送固定城市坐标，禁止重定向，忽略未声明数据', async () => {
  const plugin = await readPlugin('../../plugins/weather')
  if (!plugin.ok) throw Error()
  const decl = plugin.plugin.tools[0]!
  const requests: URL[] = []
  const registry = builtinRegistry(async (url, opts) => {
    requests.push(new URL(String(url)))
    if (opts?.redirect !== 'error') throw Error()
    return Response.json({
      current: { temperature_2m: 21.5, time: '2026-12-13T12:00', weather_code: 0, extra: 'do not pass' },
    })
  })
  const handler = registry.resolve(decl, '1.0.0')!
  expect(registry.resolve({ ...decl, effect: 'write' }, '1.0.0')).toBeUndefined()
  expect(
    registry.resolve({ ...decl, egress: { kind: 'third_party', hosts: ['example.org'] } }, '1.0.0'),
  ).toBeUndefined()
  expect(registry.resolve({ ...decl, inputSchema: {} }, '1.0.0')).toBeUndefined()
  expect(registry.resolve(decl, '1.0.1')).toBeUndefined()
  const result = await execute(
    handler,
    { city: '北京' },
    { maxRetries: 0, executionTimeoutMs: 2000, dispatchTimeoutMs: 100 },
    new AbortController().signal,
  )
  expect(result).toEqual({
    code: 'OK',
    data: { city: '北京', temperature: 21.5, time: '2026-12-13T12:00', condition: '晴' },
  })
  expect(requests[0]?.origin).toBe('https://api.open-meteo.com')
  expect(requests[0]?.searchParams.get('latitude')).toBe('39.9')
  expect(JSON.stringify(requests)).not.toContain('北京')
})
test('无效天气响应和 HTTP 限流分别归一化，拒绝非法输出', async () => {
  const plugin = await readPlugin('../../plugins/weather')
  if (!plugin.ok) throw Error()
  const decl = plugin.plugin.tools[0]!
  for (const [response, code] of [
    [Response.json({ current: { time: 'test', weather_code: 0, temperature_2m: 500 } }), 'INVALID_OUTPUT'],
    [new Response(null, { status: 429, headers: { 'Retry-After': '5' } }), 'RATE_LIMITED'],
    [new Response(null, { status: 403 }), 'PERMISSION_DENIED'],
  ] as const) {
    const handler = builtinRegistry(async () => response).resolve(decl, '1.0.0')!
    const r = await execute(
      handler,
      { city: '北京' },
      { maxRetries: 0, executionTimeoutMs: 1000, dispatchTimeoutMs: 100 },
      new AbortController().signal,
    )
    expect(r.code).toBe(code)
    if (code === 'RATE_LIMITED') expect(r.retryAfterMs).toBe(5000)
  }
})
