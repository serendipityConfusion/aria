import { requestsFileWrite, requestsProjectRun } from './file-write-request.js'
import { expect, test } from 'vitest'
import { patchText, projectContext, projectDirectory } from './project.js'

test('patch preserves literal replacements, rejects ambiguous and unread text', () => {
  expect(patchText('A\r\nB\r\n', 'B', '$&')).toBe('A\r\n$&\r\n')
  expect(patchText('aaa', 'aa', 'x')).toBeUndefined()
  expect(patchText(undefined, 'a', 'b')).toBeUndefined()
  expect(patchText('abc', 'a', '界'.repeat(22000))).toBeUndefined()
  expect(patchText('abc', 'x', '')).toBeUndefined()
})
test('recent context preserves exit status, diagnostics and latest plan', () => {
  const context = projectContext(
    [
      { id: 'a', task: 't', body: { kind: 'plan', steps: ['测试'], completed: 0 } },
      {
        id: 'b',
        task: 't',
        body: { kind: 'shell', command: 'make test', result: '退出码 1\n' + 'a'.repeat(10000) + 'ERROR' },
      },
    ],
    300,
  )
  expect(context).toContain('退出码 1')
  expect(context).toContain('ERROR')
  expect(context).toContain('测试')
  expect(context.length).toBeLessThan(600)
})
test('project only runs against one active directory', () => {
  const directory = { rootId: 'x', identity: 'id', alias: 'test', path: '' }
  expect(projectDirectory({ state: 'revoked', version: 1, directories: [directory] })).toBeUndefined()
  expect(projectDirectory({ state: 'selected', version: 1, directories: [directory, directory] })).toBeUndefined()
})

test('development verbs respect read-only and separate verification restrictions', () => {
  expect(requestsFileWrite('按照你的建议，直接帮我实现一下。')).toBe(true)
  expect(requestsFileWrite('修复测试失败')).toBe(true)
  expect(requestsFileWrite('只分析，不要修复项目问题')).toBe(false)
  expect(requestsFileWrite('如何修复报错')).toBe(false)
  for (const command of ['请运行 make test', 'pnpm -r test', 'mvn compile', './gradlew test', 'cargo test --locked'])
    expect(requestsProjectRun(command)).toBe(true)
  expect(requestsProjectRun('帮我写一份周报')).toBe(false)
  expect(requestsProjectRun('修复代码，不要运行测试', true)).toBe(false)
})
