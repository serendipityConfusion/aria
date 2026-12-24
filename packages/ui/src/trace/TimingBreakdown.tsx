import { formatDuration, type ToolTiming } from './timeline'
import type { TraceEvent } from './types'

export function TimingBar({ split }: { split: ToolTiming | undefined }) {
  if (!split || split.simple) return null
  return (
    <span className="trace-segments" aria-hidden="true">
      {split.parts.map(({ phase, ms }, i) => (
        <b key={i} data-phase={phase} style={{ flexGrow: ms }} />
      ))}
    </span>
  )
}

export function TimingBreakdown({
  event,
  records,
  split,
  overview,
}: {
  event: TraceEvent
  records: ReadonlyMap<string, TraceEvent>
  split: ToolTiming | undefined
  overview: boolean
}) {
  const approvals = (event.refs ?? []).flatMap((id) => {
    const linked = records.get(id)
    return linked?.kind === 'permission' ? [linked] : []
  })
  if (!approvals.length && !split?.label && !event.retries) return null
  return (
    <section className="trace-breakdown" aria-label="耗时拆分">
      <div>
        <strong>耗时拆分</strong>
        <span>
          {event.entry ? '原生耗时' : '工具耗时'} {formatDuration(event.duration)}
        </span>
      </div>
      {split && !!event.duration && (
        <div className="trace-breakdown-bar">
          <TimingBar split={split} />
        </div>
      )}
      {split &&
        Array.from(split.totals, ([phase, ms]) => (
          <div key={phase}>
            <span data-phase={phase}>
              {phase}
              {!overview && !split.simple && !!event.duration && (
                <small> · {Math.round((100 * ms) / event.duration)}%</small>
              )}
            </span>
            <span>{formatDuration(ms)}</span>
          </div>
        ))}
      {!split && !!event.retries && (
        <small>
          {event.state === 'retrying' ? '等待下次尝试，实际间隔尚未确定' : '缺少完整记录，无法拆分重试等待'}
        </small>
      )}
      {approvals.map((approval) => (
        <div className="trace-approval-time" key={approval.id}>
          <span>{approval.title === '确认写入' ? '写入确认' : '授权等待'} · 单独计时</span>
          <span>{approval.state === 'pending' ? '等待中' : formatDuration(approval.duration)}</span>
        </div>
      ))}
      {!overview && split?.totals.has('执行尝试') && <small>执行尝试含回执等待和未单列的派发时间。</small>}
      {split?.totals.has('未分段') && <small>部分记录缺少对应的起止事件，无法判断这段时间的用途。</small>}
    </section>
  )
}
