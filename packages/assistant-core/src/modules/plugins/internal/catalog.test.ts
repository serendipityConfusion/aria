import { expect, test } from 'vitest'
import { loadCatalog } from './catalog.js'

const assistant = { userId: 'owner', assistantId: 'main' }
const catalog = await loadCatalog('../../plugins', assistant, ['writing'])

test('检索邮件润色，只有 load 才提供正文，恢复时检查版本', async () => {
  for (const query of ['帮我润色一封邮件', '这封邮件怎么写得委婉些', '润色邮件']) {
    const result = await catalog.search({ assistant, query })
    expect(result).toMatchObject({ ok: true, hits: [{ id: 'writing.polish' }] })
    if (result.ok) expect(result.hits[0]).not.toHaveProperty('instructions')
  }
  const input = { assistant, skillId: 'writing.polish' }
  expect(await catalog.load(input)).toMatchObject({
    ok: true,
    skill: { tools: [], instructions: expect.stringContaining('原文') },
  })
  expect(await catalog.load({ ...input, version: '0.9.0' })).toEqual({ ok: false, code: 'VERSION_CHANGED' })
})
test('原话和意图关键词均可召回，邮件知识问答与无关问题不命中', async () => {
  for (const query of ['为什么天空是蓝色的？', '邮件协议是什么？', '写一段代码', '怎么查收邮件']) {
    expect(await catalog.search({ assistant, query })).toMatchObject({ hits: [] })
  }
  expect(await catalog.search({ assistant, query: '正式一点', keywords: ['邮件润色'] })).toMatchObject({
    hits: [{ id: 'writing.polish' }],
  })
})
test('助手或用户未启用时不能搜到或直接加载', async () => {
  for (const other of [
    { ...assistant, userId: 'other' },
    { ...assistant, assistantId: 'other' },
  ]) {
    expect(await catalog.search({ assistant: other, query: '润色邮件' })).toMatchObject({ hits: [] })
    expect(await catalog.load({ assistant: other, skillId: 'writing.polish' })).toMatchObject({ ok: false })
  }
  const disabled = await loadCatalog('../../plugins', assistant, [])
  expect(await disabled.load({ assistant, skillId: 'writing.polish' })).toMatchObject({ ok: false })
})

test('workflow choices expose metadata only and track enabled skills per assistant', async () => {
  const disabled: string[] = []
  const c = await loadCatalog('../../plugins', assistant, ['writing'], undefined, ['main'], async () => disabled)
  expect(await c.workflowSkills(assistant)).toEqual([{ id: 'writing.polish', name: '邮件润色', version: '1.0.0' }])
  expect(await c.workflowSkills({ ...assistant, assistantId: 'life' })).toEqual([])
  disabled.push('writing')
  expect(await c.workflowSkills(assistant)).toEqual([])
})
