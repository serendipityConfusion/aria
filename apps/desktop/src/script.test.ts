import { test, expect } from 'vitest'
import { runScript } from '@aria/assistant-core/platform/script'
test('脚本只能通过 JSON 交互，不暴露宿主 API，异常和无限循环被终止', async () => {
  const run = (source: string) => runScript(source, { n: 7 }, new AbortController().signal)
  expect(
    await run(
      'function run({n}){return {answer:n*6, host:[typeof process,typeof require,typeof fetch,typeof std,typeof os]}}',
    ),
  ).toEqual({ answer: 42, host: Array(5).fill('undefined') })
  await expect(run('function run(){while(true){}}')).rejects.toThrow()
  await expect(run('function run(){return {x:"x".repeat(65537)}}')).rejects.toThrow()
  await expect(run('throw new Error("ignored")')).rejects.toThrow()
})
