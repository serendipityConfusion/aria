import type { TraceEvent } from './types.js'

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
