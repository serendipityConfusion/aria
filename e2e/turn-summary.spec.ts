import { test, expect } from '@playwright/test'
import { describeTools, groupCalls } from '../packages/ui/src/trace/summary.js'
import type { TraceEvent } from '../packages/ui/src/trace/types.js'

function row(title: string, state: TraceEvent['state'] = 'succeeded', status = '完成'): TraceEvent {
  return { id: title, kind: 'tool', turn: '1', title, state, status, isTool: true, issue: false, subject: '' }
}

test('对话按工具计数，重试成功和授权不另算一步', () => {
  const steps = [row('搜索'), row('读取'), { ...row('读取'), issue: true, retries: 1 }, row('读取'), row('写入')]
  expect(describeTools([...steps, { ...row('授权'), kind: 'permission', isTool: false }])).toMatchObject({
    title: '已完成 5 步',
    brief: '搜索 1 次，读取 3 次，写入 1 次',
    tone: 'done',
  })
  expect(describeTools([{ ...row('请求'), kind: 'model', isTool: false }])).toBeNull()
})
test('摘要优先呈现回执核对、待审批及未恢复失败，不误报完成', () => {
  const failed = { ...row('命令', 'failed', '退出码 1'), subject: 'pnpm' }
  const pending = row('写入', 'pending', '等待确认写入')
  expect(describeTools([failed, row('读取', 'running')])).toMatchObject({
    tone: 'error',
    brief: expect.stringContaining('退出码 1'),
  })
  expect(describeTools([failed, pending])).toMatchObject({ title: '等待确认写入', tone: 'wait' })
  expect(describeTools([pending, row('创建日程', 'unknown', '日程待核对')])).toMatchObject({ title: '日程待核对' })
  expect(describeTools([row('读取', 'running'), row('搜索', 'running')])?.title).toContain('2')
  expect(describeTools([row('命令', 'info', '未记录')])?.title).not.toContain('完成')
})
test('只合并同一轮连续成功的同类调用，保留失败、重试和写入记录', () => {
  const read = { ...row('读取'), toolId: 'files.read' }
  const search = { ...row('检索'), toolId: 'files.search' }
  const command = { ...row('命令'), kind: 'command' as const }
  const write = { ...row('写入'), toolId: 'files.write' }
  const records = [
    read,
    read,
    { ...read, issue: true },
    read,
    { ...read, turn: '2' },
    search,
    search,
    write,
    write,
    command,
    command,
    { ...command, state: 'failed' as const },
    command,
  ]
  const groups = groupCalls(records)
  expect(groups.map((g) => g.rows.length)).toEqual([2, 1, 1, 1, 2, 1, 1, 2, 1, 1])
  expect(groups.flatMap((g) => g.rows)).toEqual(records)
})
