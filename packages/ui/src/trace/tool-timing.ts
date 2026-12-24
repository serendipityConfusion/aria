import type { TimelineEvent } from '@aria/contracts'
import type { TraceEvent } from './types.js'

type Phase = '派发等待' | '执行尝试' | '重试等待' | '未分段'
type Part = { phase: Phase; ms: number }

function phaseBetween(from: TimelineEvent, to: TimelineEvent): Phase {
  const attempt = from.data.attempt
  if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) return '未分段'
  if (from.type === 'tool.retry') {
    // delayMs is the scheduled backoff. Only the next dispatch closes the actual wait.
    return to.type === 'tool.attempt' && to.data.attempt === attempt + 1 ? '重试等待' : '未分段'
  }
  // Calendar results have no attempt number and are never retried.
  const calendar = to.type === 'tool.result' && to.data.toolId === 'calendar.create' && to.data.attempt == null
  if (to.data.attempt !== attempt && !(calendar && attempt === 1)) return '未分段'
  if (from.type === 'tool.attempt' && to.type === 'device.accepted') return '派发等待'
  if (to.type !== 'tool.retry' && to.type !== 'tool.result') return '未分段'
  if (to.data.phase === 'dispatch') return from.type === 'tool.attempt' ? '派发等待' : '未分段'
  return '执行尝试'
}

// Use the same event boundaries as the trace bar. Attempt ledger timestamps are
// recorded separately, before the corresponding events are published.
export function splitToolTime(event: TraceEvent) {
  const { start, duration, events } = event
  if (!event.isTool || !events || start == null || duration == null || duration < 0) return
  const parts: Part[] = []
  let previous: TimelineEvent | undefined
  let cursor = start
  for (const e of events) {
    if (
      e.type !== 'tool.attempt' &&
      e.type !== 'device.accepted' &&
      e.type !== 'tool.retry' &&
      e.type !== 'tool.result'
    )
      continue
    const time = Date.parse(e.time)
    if (!Number.isFinite(time) || time < cursor || time > start + duration) return
    if (previous) parts.push({ phase: phaseBetween(previous, e), ms: time - cursor })
    else if (time !== start || e.type !== 'tool.attempt') return
    previous = e
    cursor = time
    if (e.type === 'tool.result') break
  }
  if (previous?.type !== 'tool.result' || cursor !== start + duration) return
  const totals = new Map<Phase, number>()
  for (const { phase, ms } of parts) totals.set(phase, (totals.get(phase) ?? 0) + ms)
  const simple = totals.size === 1 && totals.has('执行尝试')
  // A retry may only be visible in an older audit log, with no interval boundaries.
  if (event.retries && !totals.has('重试等待') && !totals.has('未分段')) return
  return { parts, totals, simple }
}
