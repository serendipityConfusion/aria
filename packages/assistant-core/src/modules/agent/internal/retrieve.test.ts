import { test, expect } from 'vitest'
import { retrieveTools } from './retrieve.js'
import type { LoadedSkill } from '../../plugins/contract/index.js'
test('large optional catalogs keep the explicit tool, Chinese match, dependencies and receipts', () => {
  const tools = Array.from({ length: 201 }, (_, i) => ({
    id: 'test.item' + i,
    description: i === 199 ? '根据发票生成报销单' : '查找资料',
  }))
  const skill = { tools, optionalTools: tools.slice(1).map((t) => t.id) } as unknown as LoadedSkill
  const selected = retrieveTools(skill, '使用 test.item200 处理报销单', ['test.item180'])
  expect(selected.tools).toHaveLength(8)
  expect(selected.tools.map((t) => t.id)).toEqual(
    expect.arrayContaining(['test.item0', 'test.item180', 'test.item199', 'test.item200']),
  )
  expect(skill.tools.length).toBe(201)
})
