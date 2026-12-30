import { useState } from 'react'
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  FileDiff,
  FileText,
  ListChecks,
  LoaderCircle,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import { RecordDetail } from './RecordDetail'
import { groupCalls, describeTools } from './summary'
import { elapsed, formatDuration } from './timeline'
import type { TraceEvent } from './types'

type Navigation = { id: string; inspect: (event: TraceEvent) => void }

function ToolRow({ id, record, inspect }: Navigation & { record: TraceEvent }) {
  const [open, setOpen] = useState(false)
  const Icon =
    record.kind === 'command'
      ? SquareTerminal
      : record.kind === 'file' || record.toolId === 'files.write'
        ? FileDiff
        : record.toolId?.endsWith('.search')
          ? Search
          : record.toolId?.endsWith('.read')
            ? FileText
            : Wrench
  return (
    <details className="tool-row" data-event={record.id} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <Icon />
        <strong>{record.title}</strong>
        <span title={record.subject}>{[record.subject, record.summary].filter(Boolean).join(' · ')}</span>
        <small data-state={record.state}>{record.status}</small>
        {record.duration != null && <small className="tool-duration">{formatDuration(record.duration)}</small>}
        <ChevronRight />
      </summary>
      {open && (
        <div className="tool-inline">
          <RecordDetail id={id} record={record} tab={record.entry ? '概览' : '结果'} inline />
          <button onClick={() => inspect(record)}>
            查看此调用的链路 <ArrowUpRight />
          </button>
        </div>
      )}
    </details>
  )
}

export function ToolSummary({ id, records, inspect }: Navigation & { records: TraceEvent[] }) {
  const summary = describeTools(records)
  const first = records[0]
  if (!summary || !first) return null
  const duration = records.every((r) => r.start != null && r.duration != null) ? elapsed(records) : undefined
  const Icon =
    summary.tone === 'done'
      ? CheckCircle2
      : summary.tone === 'running'
        ? LoaderCircle
        : summary.tone === 'wait'
          ? Clock
          : summary.tone === 'error'
            ? AlertCircle
            : ListChecks
  return (
    <details className="tool-group" data-tone={summary.tone}>
      <summary>
        <Icon className={summary.tone === 'running' ? 'spin' : ''} />
        <strong>{summary.title}</strong>
        <span>{summary.brief && '· ' + summary.brief}</span>
        {duration != null && (
          <small className="tool-duration" title="仅统计工具调用，重叠部分只计一次">
            工具 {formatDuration(duration)}
          </small>
        )}
        <small className="expand">展开</small>
        <small className="collapse">收起</small>
        <ChevronRight />
      </summary>
      <div className="tool-steps">
        {groupCalls(records).map(({ label, rows }) => {
          const items = rows.map((record) => <ToolRow key={record.id} id={id} record={record} inspect={inspect} />)
          return rows.length === 1 ? (
            items
          ) : (
            <details className="tool-batch" key={rows[0]!.id}>
              <summary>
                <ChevronRight />
                <strong>
                  {label} · {rows.length} 次
                </strong>
                <span>
                  {rows
                    .map((row) => row.subject)
                    .filter(Boolean)
                    .join('、')}
                </span>
                <small>已完成</small>
              </summary>
              {items}
            </details>
          )
        })}
        <button onClick={() => inspect(first)}>
          查看本轮链路 <ArrowUpRight />
        </button>
      </div>
    </details>
  )
}
