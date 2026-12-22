import type { TimelineEvent } from '@aria/contracts'

// 旧版只在自动压缩的开始事件上记录 taskId，结束事件没有来源。
// 一并隐藏这对空事件，避免链路把剩下的开始事件误判为正在压缩。
export function withoutAutomaticSkips(events: readonly TimelineEvent[]) {
  let start: TimelineEvent | undefined
  const hidden = new Set<number>()
  for (const e of events) {
    if (e.type === 'compact.started') start = e
    if (e.type !== 'compact.completed' && e.type !== 'compact.failed') continue
    const manual = e.data.manual ?? start?.data.manual ?? (start && !start.taskId)
    if (e.type === 'compact.completed' && e.data.status === 'skipped' && !manual) {
      if (start) hidden.add(start.seq)
      hidden.add(e.seq)
    }
    start = undefined
  }
  return hidden.size ? events.filter((e) => !hidden.has(e.seq)) : events
}
