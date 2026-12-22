import { blockedPermission } from './codex-chat.js'
import type { TraceEvent } from './types.js'

export type Interval = { start: number; end: number }
export type Span = Interval & { event: TraceEvent }

export function formatDuration(duration?: number) {
  if (duration == null) return '未记录'
  return duration < 1000 ? duration + ' ms' : (duration / 1000).toFixed(2) + ' s'
}

export function timedSpans(events: TraceEvent[]): Span[] {
  return events
    .flatMap((event) => {
      const { start, duration } = event
      if (start == null || duration == null || !Number.isFinite(start + duration) || duration < 0) return []
      return [{ event, start, end: start + duration }]
    })
    .sort((a, b) => a.start - b.start)
}

// 时间线保留轮次间空闲。汇总只计算执行区间并集，避免并行调用重复计时。
export function elapsed(events: TraceEvent[]) {
  const spans = timedSpans(events)
  if (!spans.length) return undefined
  let end = -Infinity
  let total = 0
  for (const span of spans) {
    total += Math.max(0, span.end - Math.max(end, span.start))
    end = Math.max(end, span.end)
  }
  return total
}

function matches(event: TraceEvent, query: string) {
  const fields = [
    event.title,
    event.subject,
    event.status,
    event.toolId,
    event.code,
    event.model?.model,
    event.model?.destination,
    event.model?.errorCode,
    ...(event.retries
      ? (event.events?.filter((e) => e.type === 'tool.retry').map((e) => String(e.data.code ?? '')) ?? [])
      : []),
  ]
  return !query || fields.some((field) => field?.toLowerCase().includes(query))
}

export function lane(event: TraceEvent) {
  if (event.kind === 'model') return '模型'
  if (event.kind === 'permission') return '授权'
  return event.isTool || event.kind === 'tool' ? '工具' : '其他'
}

export function category(event: TraceEvent) {
  return {
    model: '模型',
    permission: '授权',
    tool: '工具',
    command: '工具',
    file: '文件',
    task: '任务',
    step: '步骤',
    notice: '进度',
    compact: '压缩',
    switch: '切换',
    handoff: '交接',
  }[event.kind]
}

export function chart(events: TraceEvent[], timed: boolean) {
  const spans = timed ? timedSpans(events) : events.map((event, i) => ({ event, start: i, end: i + 1 }))
  const start = spans[0]?.start ?? 0
  const end = spans.reduce((max, span) => Math.max(max, span.end), start)
  const width = end - start || 1
  const percent = (position: number) => ((position - start) / width) * 100 + '%'
  const lanes = ['模型', '工具', '授权', '其他'].filter((name) => spans.some(({ event }) => lane(event) === name))
  const boundaries = new Map<string, number>()
  for (const span of spans) if (!boundaries.has(span.event.turn)) boundaries.set(span.event.turn, span.start)
  return { spans, lanes, boundaries, percent, start, width }
}

export function accepts(event: TraceEvent, categoryName: string) {
  return (
    categoryName === '全部' ||
    category(event) === categoryName ||
    (categoryName === '工具' && event.isTool) ||
    (categoryName === '授权' && !!event.entry && blockedPermission(event.entry))
  )
}

export function filterEvents(
  events: TraceEvent[],
  spans: Span[],
  range: Interval | null,
  kind: string,
  issues: boolean,
  query: string,
) {
  const within = range
    ? new Set(spans.filter((span) => span.start <= range.end && span.end >= range.start).map((span) => span.event.id))
    : null
  const search = query.trim().toLowerCase()
  return new Set(
    events
      .filter(
        (event) =>
          (!issues || event.issue) &&
          (!within || within.has(event.id)) &&
          accepts(event, kind) &&
          matches(event, search),
      )
      .map((event) => event.id),
  )
}
