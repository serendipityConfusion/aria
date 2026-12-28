import { discrepancies, labels, type evidence } from './evidence'
import type { TraceEvent } from './types'

export type Results = ReturnType<typeof evidence> & { inspect: (row: TraceEvent) => void }

export function ExecutionResults({ results, undone = false }: { results: Results; undone?: boolean }) {
  const { items, answer, inspect } = results
  const warnings = discrepancies(answer, items, undone)
  // Project commands have their own expandable receipt and undo controls below.
  const visible = items.filter((item) => !item.command)
  if (!visible.length && !warnings.length) return null
  return (
    <section className="execution-results" aria-label="执行结果">
      <strong>执行结果</strong>
      {warnings.length > 0 && (
        <p role="status" data-state="unknown">
          回复与回执可能不一致 · {warnings.join('；')}
        </p>
      )}
      {visible.map(({ row, operation, target, stale, undone: reverted }) => (
        <div key={row.id}>
          <span>
            {labels[operation]}
            {target && ' · ' + target}
          </span>
          <span data-state={reverted ? 'cancelled' : stale ? 'pending' : row.state}>
            {reverted ? '已撤销' : stale ? '变更前 · 待验证' : row.status}
          </span>
          <button
            type="button"
            aria-label={'查看链路 · ' + labels[operation] + ' ' + target}
            onClick={() => inspect(row)}
          >
            查看链路
          </button>
        </div>
      ))}
    </section>
  )
}
