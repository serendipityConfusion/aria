import type { TraceEvent } from './types.js'

// A wall-clock breakdown, not a sum of possibly parallel operation durations.
const priority = ['审批等待', '网络重试', '工具执行', '回复输出', '任务启动', '首字等待', '未分段'] as const
type Phase = (typeof priority)[number]

export function splitTurnTime(turn: TraceEvent, events: TraceEvent[]) {
  const { turnTiming: timing, start, duration } = turn
  if (!timing || start == null || duration == null || duration < 0) return
  const begin = start
  const end = start + duration
  const changes: { at: number; phase: Phase; delta: number }[] = []
  function add(phase: Phase, a: number, b: number) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b <= a || a >= end || b <= begin) return
    changes.push({ at: Math.max(begin, a), phase, delta: 1 }, { at: Math.min(end, b), phase, delta: -1 })
  }
  add('未分段', start, end)
  const running = turn.state === 'running'
  const started = timing.started ?? (running ? end : undefined)
  const first = timing.output[0]?.first
  if (started != null && started >= start && started <= end) {
    add('任务启动', start, started)
    if (first != null && first <= end) add('首字等待', started, first)
    else if (running && !timing.lastProgress) add('首字等待', started, end)
  }
  for (const span of timing.output) add('回复输出', span.first, span.last)
  for (const row of events) {
    if (row.turn !== turn.turn || row.start == null) continue
    const phase =
      row.kind === 'permission' ? '审批等待' : row.kind === 'network' ? '网络重试' : row.isTool ? '工具执行' : undefined
    if (!phase) continue
    if (row.duration != null) add(phase, row.start, row.start + row.duration)
    else if (running && row.kind === 'permission' && row.state === 'pending') add(phase, row.start, end)
  }
  changes.sort((a, b) => a.at - b.at)
  const counts = new Map<Phase, number>()
  const totals = new Map<Phase, number>()
  const parts: { phase: Phase; ms: number }[] = []
  let cursor = start
  for (const change of changes) {
    if (change.at > cursor) {
      const phase = priority.find((key) => (counts.get(key) ?? 0) > 0) ?? '未分段'
      const ms = change.at - cursor
      totals.set(phase, (totals.get(phase) ?? 0) + ms)
      const prev = parts.at(-1)
      if (prev?.phase === phase) prev.ms += ms
      else parts.push({ phase, ms })
      cursor = change.at
    }
    counts.set(change.phase, (counts.get(change.phase) ?? 0) + change.delta)
  }
  return { parts, totals }
}
