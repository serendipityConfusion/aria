import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const path = (name) => fileURLToPath(new URL(name, import.meta.url))
const sample = (name) => path('../../../apps/desktop/examples/dependencies/' + name + '.json')
const run = (...args) => promisify(execFile)(process.execPath, [path('./plugins.mjs'), ...args])
const quote = sample('quote')
const estimate = sample('estimate')

test('离线示例按文件区分缺失、未启用与仅匹配，保留可选性，不输出脚本正文', async () => {
  for (const [status, args] of [
    ['missing', []],
    ['disabled', ['--disabled', estimate]],
    ['restricted', [estimate]],
  ]) {
    const { stdout } = await run(quote, ...args)
    const [consumer, provider] = JSON.parse(stdout)
    assert.deepEqual(
      consumer.references.map((r) => [r.skill, r.status, !!r.optional]),
      [
        ['quote.total', status, false],
        ['quote.notes', status, true],
      ],
    )
    if (provider) assert.deepEqual(provider.exports, ['rates.multiply'])
    assert.doesNotMatch(stdout, /function run/)
  }
})

test('离线诊断拒绝同一包重复指定和目录输入', async () => {
  await assert.rejects(run(estimate, '--disabled', estimate), /只允许每个插件提供一个版本/)
  await assert.rejects(run(path('.')), /请选择普通 JSON 文件/)
})
