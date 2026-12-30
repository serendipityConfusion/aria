import type { TraceEvent } from './types.js'

function batchLabel(row: TraceEvent) {
  if (!row.isTool || row.issue || row.state !== 'succeeded') return
  if (row.kind === 'command' || row.toolId?.startsWith('shell.')) return '执行命令'
  if (['files.read', 'reports.read', 'read_file'].includes(row.toolId ?? '')) return '读取文件'
  if (['files.search', 'reports.search', 'search_files'].includes(row.toolId ?? '')) return '检索文件'
}
export function groupCalls(records: TraceEvent[]) {
  const groups: { label: string | undefined; rows: TraceEvent[] }[] = []
  for (const row of records) {
    const label = batchLabel(row)
    const last = groups.at(-1)
    const first = last?.rows[0]
    if (label && last?.label === label && first && first.turn === row.turn && first.segment === row.segment)
      last.rows.push(row)
    else groups.push({ label, rows: [row] })
  }
  return groups
}

export function describeTools(records: TraceEvent[]) {
  const steps = records.filter((r) => r.isTool)
  if (!steps.length) return null
  const wait =
    steps.find((r) => r.state === 'unknown') ?? steps.find((r) => r.state === 'pending' || r.state === 'waiting')
  if (wait) return { tone: 'wait', title: wait.status, brief: wait.subject || wait.title }
  const error = steps.find((r) => ['failed', 'denied', 'interrupted', 'cancelled'].includes(r.state))
  if (error)
    return {
      tone: 'error',
      title: error.title,
      brief: [error.status, error.code, error.subject].filter(Boolean).join(' · '),
    }
  const active = steps.filter((r) => r.state === 'running' || r.state === 'retrying')
  const completed = steps.filter((r) => r.state === 'succeeded').length
  const progress = completed ? '已完成 ' + completed + ' 步' : ''
  const first = active[0]
  if (first) {
    const title =
      active.length > 1 ? active.length + ' 步进行中' : first.state === 'retrying' ? first.status : '正在' + first.title
    return { tone: 'running', title, brief: [first.subject || first.title, progress].filter(Boolean).join(' · ') }
  }
  if (completed !== steps.length) return { tone: 'info', title: '部分结果未记录', brief: steps.length + ' 步' }
  const groups = Map.groupBy(steps, (r) => r.title)
  return {
    tone: 'done',
    title: progress,
    brief: Array.from(groups, ([title, rows]) => title + ' ' + rows.length + ' 次').join('，'),
  }
}
