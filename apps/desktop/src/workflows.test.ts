import { expect, test } from 'vitest'
import { workflows } from '@aria/contracts/workflows'

test.each([
  ['weekly', 'files', /周报.*来源文件.*不修改/],
  ['meeting', 'calendar', /时间范围和时长.*空档.*确认.*不写入/],
  ['review', 'files', /授权目录.*方案.*确认.*预览.*不要删除/],
  ['downloads', 'files', /授权.*下载目录.*确认.*预览.*不删除/],
] as const)('模板 %s 在现有权限内生成可编辑草稿', (id, requires, pattern) => {
  const template = workflows.find((w) => w.id === id)
  expect(template?.requires).toBe(requires)
  expect(template?.text).toMatch(pattern)
  expect(template?.text).not.toMatch(/^\//)
})
