import { readdirSync, readFileSync } from 'node:fs'
import { dirname, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'
import { test, expect } from 'vitest'

// 项目内部只允许按契约表中的方向导入。类型、转导出和动态导入也计入检查。
const edges: Record<string, string[]> = {
  devices: ['access', 'audit'],
  channels: ['devices', 'agent', 'access', 'models', 'audit'],
  agent: ['audit', 'plugins', 'access', 'tasks', 'context', 'conversations', 'models', 'tools'],
  context: ['models', 'access', 'conversations'],
  conversations: [],
  tasks: ['audit'],
  audit: [],
  tools: ['devices', 'access', 'plugins', 'tasks', 'audit'],
  access: ['audit'],
  plugins: [],
  models: [],
}
const modules = resolve('src/modules')
function forbidden(file: string, source: string) {
  const from = file.split('/')[0]!
  return ts.preProcessFile(source, true, true).importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith('.')) return []
    const dest = normalize(resolve(modules, dirname(file), fileName))
    const path = relative(modules, dest)
    const target = path.split('/')[0]!
    if (target === from || path.startsWith('../platform/')) return []
    return path === target + '/contract/index.js' && edges[from]?.includes(target) ? [] : [file + ' -> ' + fileName]
  })
}
test('没有模块可以越过公开契约或反向依赖装配层', () => {
  const files = readdirSync(modules, { recursive: true, encoding: 'utf8' }).filter(
    (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
  )
  expect(files.length).toBeGreaterThan(0)
  expect(files.flatMap((f) => forbidden(f, readFileSync(resolve(modules, f), 'utf8')))).toEqual([])
})
test('禁止上下文模块导入任务模块，即便只导入类型或跨模块转导出', () => {
  for (const statement of [
    "import type { TaskManager } from '../../tasks/contract/index.js'",
    "export * from '../../models/internal/provider.js'",
    "await import('../../../composition/runtime.js')",
  ])
    expect(forbidden('context/internal/test.ts', statement)).toHaveLength(1)
})
