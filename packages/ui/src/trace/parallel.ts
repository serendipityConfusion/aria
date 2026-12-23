import type { TimelineEvent } from '@aria/contracts'

export function parallelReads(events: readonly TimelineEvent[]) {
  const calls = events.filter((e) => e.type === 'tool.call')
  if (calls.length < 2) return
  const receipts = new Map(events.filter((e) => e.type === 'tool.result').map((e) => [e.data.callId, e.data]))
  const started = new Set(events.filter((e) => e.type === 'tool.attempt').map((e) => e.data.callId))
  let completed = 0
  const rows = calls.map(({ seq, data }) => {
    const result = receipts.get(data.callId)
    let status = started.has(data.callId) ? '执行中' : '排队中'
    if (result?.status === 'succeeded') {
      completed++
      status = String(result.summary ?? '读取成功')
    } else if (result) status = result.status === 'cancelled' ? '已取消' : '失败 · ' + String(result.code)
    return { seq, name: String(data.toolId), status, id: String(data.callId) }
  })
  return { rows, title: `并发查询 · 已完成 ${completed}/${calls.length} 项` }
}
