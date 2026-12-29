import { expect, test, vi } from 'vitest'
import { scanTools } from './eligibility.js'
import type { AccessDecision } from '../../access/contract/index.js'
import type { LoadedSkill, ToolDecl } from '../../plugins/contract/index.js'

const tool: ToolDecl = {
  id: 'files.read',
  permission: 'file.read',
  target: 'device',
  effect: 'read',
  egress: { kind: 'none' },
  longRunning: false,
  description: '读取',
  permissionReason: '核查',
  inputSchema: {},
  outputSchema: {},
}
const scope = { userId: 'owner', assistantId: 'main', conversationId: 'chat' }
function step(id: string, extra: Partial<LoadedSkill> = {}) {
  return {
    scope,
    profileId: 'profile',
    recipient: 'model',
    skill: {
      id,
      version: '1.0.0',
      pluginId: 'report',
      name: id,
      description: '',
      instructions: '',
      tools: [tool],
      ...extra,
    },
  }
}
const allow: AccessDecision = { decision: 'allow', policyRevision: 1, reason: 'ok', rootId: 'A' }
const policy = { check: async () => allow }
const a = step('report.create'),
  b = step('report.review')
test('同一步相同范围共享定义，来源去重，资格检查不触发执行、审批或审计', async () => {
  const effect = vi.fn()
  const readOnly = { ...policy, execute: effect, request: effect, audit: effect }
  const result = await scanTools(readOnly, [a, b, a])
  expect(result).toHaveLength(1)
  expect(result[0]?.sources.map((s) => s.id)).toEqual([a.skill.id, b.skill.id])
  expect(effect).not.toHaveBeenCalled()
})
test('目录、接收方、助手、审批方式及权限结果分别隔离', async () => {
  const check = vi
    .fn(policy.check)
    .mockResolvedValueOnce(allow)
    .mockResolvedValueOnce({ ...allow, rootId: 'B' })
    .mockResolvedValueOnce({ ...allow, decision: 'request' })
    .mockResolvedValueOnce({ ...allow, decision: 'deny' })
  const result = await scanTools({ check }, [
    a,
    b,
    b,
    b,
    { ...b, recipient: 'other' },
    { ...b, scope: { ...scope, assistantId: 'life' } },
    step('report.external', { binding: 'once' }),
  ])
  expect(result).toHaveLength(7)
  expect(result.slice(0, 2).map((r) => [r.access.rootId, r.sources.map((s) => s.id)])).toEqual([
    ['A', [a.skill.id]],
    ['B', [b.skill.id]],
  ])
  expect(result.slice(2, 4).map((r) => r.access.decision)).toEqual(['request', 'deny'])
})
test('工具身份冲突拒绝覆盖，不同包同短名独立', async () => {
  for (const extra of [
    { version: '1.0.1' },
    { tools: [{ ...tool, permission: 'other' }] },
    { toolDigests: { 'files.read': 'changed' } },
  ]) {
    await expect(scanTools(policy, [a, step('report.other', extra)])).rejects.toThrow('TOOL_ID_CONFLICT')
  }
  expect(
    (await scanTools(policy, [a, step('report.other', { tools: [{ ...tool, id: 'other.read' }] })])).map(
      (r) => r.tool.id,
    ),
  ).toEqual(['files.read', 'other.read'])
})
