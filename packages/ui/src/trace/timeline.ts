import { blockedPermission } from './codex-chat.js'
import { splitToolTime } from './tool-timing.js'
import type { TraceEvent } from './types.js'

export type Interval = { start: number; end: number }
export type Span = Interval & { event: TraceEvent }
export type ToolTiming = NonNullable<ReturnType<typeof splitToolTime>> & { label: string | undefined }

export function formatDuration(duration?: number) {
  if (duration == null || !Number.isFinite(duration) || duration < 0) return '未记录'
  return duration < 1000 ? duration + ' ms' : (duration / 1000).toFixed(2) + ' s'
}

export function retryPlan(delay: unknown) {
  return typeof delay === 'number' && Number.isFinite(delay) && delay >= 0
    ? '计划等待 ' + formatDuration(delay) + ' 后重试'
    : '计划重试'
}

function measured(event: TraceEvent): Span | undefined {
  const { start, duration } = event
  if (start == null || duration == null || !Number.isFinite(start + duration) || duration < 0) return
  return { event, start, end: start + duration }
}

export function timedSpans(events: TraceEvent[]): Span[] {
  return events
    .map(measured)
    .filter((span) => span !== undefined)
    .sort((a, b) => a.start - b.start)
}

// Only an explicit edge establishes direction. An interval may include other work or approval.
export function relationTiming(upstream: TraceEvent, downstream: TraceEvent) {
  if (!downstream.refs?.includes(upstream.id)) return
  const from = measured(upstream)
  const to = measured(downstream)
  if (!from || !to) return
  const gap = to.start - from.end
  if (gap >= 0) return { ms: gap, label: '间隔 ' + formatDuration(gap) }
  const overlap = Math.min(from.end, to.end) - Math.max(from.start, to.start)
  if (overlap > 0) return { ms: overlap, label: '重叠 ' + formatDuration(overlap) }
}

// Keep the scale and reference event stable when a filter hides part of the trace.
export function compareTimings(records: ReadonlyMap<string, TraceEvent>) {
  let longest = 0
  const deltas = new Map<string, string>()
  const splits = new Map<string, ToolTiming>()
  for (const event of records.values()) {
    if (event.duration != null && Number.isFinite(event.duration)) longest = Math.max(longest, event.duration)
    const split = splitToolTime(event)
    if (split) {
      const label = split.simple
        ? undefined
        : Array.from(split.totals, ([phase, ms]) => phase + ' ' + formatDuration(ms)).join(' · ')
      splits.set(event.id, { ...split, label })
    }
    // Multiple upstream links have separate intervals in the detail pane.
    if (event.refs?.length !== 1) continue
    const upstream = records.get(event.refs[0]!)
    if (!upstream) continue
    const delta = relationTiming(upstream, event)
    if (delta?.ms) deltas.set(event.id, delta.label)
  }
  return { longest, deltas, splits }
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
    event.message?.text,
    event.message?.model,
    event.model?.reasoningKind && '思考',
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
  if (event.kind === 'user' || event.kind === 'answer') return '对话'
  if (event.kind === 'reasoning' || event.kind === 'native') return '模型'
  if (event.kind === 'network') return '网络'
  if (event.kind === 'model') return '模型'
  if (event.kind === 'permission') return '授权'
  return event.isTool || event.kind === 'tool' ? '工具' : '其他'
}

export function category(event: TraceEvent) {
  if (event.kind === 'step' && event.isTool) return '工具'
  return {
    user: '用户',
    answer: '回复',
    reasoning: '思考',
    native: '模型',
    network: '网络',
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
  const width = end - start
  const percent = (position: number) => ((position - start) / (width || 1)) * 100 + '%'
  const lanes = ['对话', '模型', '网络', '工具', '授权', '其他'].filter((name) =>
    spans.some(({ event }) => lane(event) === name),
  )
  const boundaries = new Map<string, number>()
  for (const span of spans) if (!boundaries.has(span.event.turn)) boundaries.set(span.event.turn, span.start)
  return { spans, lanes, boundaries, percent, start, width, timed }
}

export function accepts(event: TraceEvent, categoryName: string) {
  return (
    categoryName === '全部' ||
    (categoryName === '交互' &&
      (!!event.message ||
        !!event.model ||
        event.kind === 'native' ||
        event.isTool ||
        event.kind === 'permission' ||
        event.entry?.kind === 'commentary')) ||
    (categoryName === '思考' && !!event.model?.reasoningKind) ||
    category(event) === categoryName ||
    (categoryName === '步骤' && event.kind === 'step') ||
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
