import { expect, test } from 'vitest'
import { studio } from './studio.js'
import { starter } from './sdk.js'
test('studio limits explicit tests to sandbox scripts and checks input and output contracts', async () => {
  const pkg = starter('counter', 'script')
  const input = { kind: 'run', pkg, tool: 'counter.count', params: { text: '中文' }, confirm: true }
  await expect(studio({ ...input, confirm: false })).rejects.toThrow('FORBIDDEN')
  await expect(studio({ ...input, tool: 'shell.read' })).rejects.toThrow('FORBIDDEN')
  await expect(studio({ ...input, params: { x: 1 } })).rejects.toThrow('STUDIO_INPUT')
  expect(await studio(input)).toEqual({ count: 2 })
  pkg.files.at(-1)!.text = 'function run(){return {count:"bad"}}'
  await expect(studio(input)).rejects.toThrow('STUDIO_OUTPUT')
  pkg.files.at(-1)!.text = 'throw Error("private")'
  expect(await studio({ kind: 'check', pkg })).toMatchObject({ scripts: ['counter.count'] })
  await expect(studio(input)).rejects.toThrow('STUDIO_FAILED')
})
