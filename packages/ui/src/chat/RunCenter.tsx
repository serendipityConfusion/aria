import { useState, useEffect } from 'react'
import type { RunItem } from '@aria/contracts'
import { api } from '../api'
export function RunControls({ row, refresh }: { row: RunItem; refresh: (r: RunItem) => void }) {
  const [draft, set] = useState<RunItem>()
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  async function update(action: string) {
    if (busy) return
    lock(true)
    fail('')
    try {
      const value = await api<RunItem>('conversations/' + encodeURIComponent(row.conversationId) + '/control', {
        ...(action === 'limits' ? draft : row),
        action,
      })
      refresh(value)
      set(undefined)
    } catch {
      fail('任务已变化或预算无效，请刷新后核对。')
    } finally {
      lock(false)
    }
  }
  return (
    <section className="run-center" aria-label="调度与预算">
      <small>{row.paused || (row.active ? '处理中' : '等待下一步')}</small>
      <small>
        {Math.floor(row.elapsed / 60000)} 分钟 · {row.used} Token
        {row.unknown ? ' · ' + row.unknown + ' 笔用量未知' : ''}
        {row.rate > 0 ? ' · 估算 ' + ((row.rate * row.used) / 1e6).toFixed(4) : ''}
      </small>
      <button disabled={busy} onClick={() => void update(row.paused ? 'resume' : 'pause')}>
        {row.paused ? '恢复调度' : '下一步前暂停'}
      </button>
      <button disabled={busy} onClick={() => set(draft ? undefined : row)}>
        {draft ? '收起' : '预算与优先级'}
      </button>
      {draft && (
        <fieldset disabled={busy}>
          <label>
            优先级
            <select value={draft.priority} onChange={(e) => set({ ...draft, priority: Number(e.target.value) })}>
              {['普通', '优先', '最高'].map((s, i) => (
                <option key={i} value={i}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          {(['minutes', 'tokens', 'rate', 'cost'] as const).map((k) => (
            <label key={k}>
              {{ minutes: '分钟上限', tokens: 'Token 上限', rate: '每百万 Token 综合单价', cost: '估算费用上限' }[k]}
              <input
                type="number"
                min={0}
                value={draft[k]}
                onChange={(e) => set({ ...draft, [k]: Number(e.target.value) })}
              />
            </label>
          ))}
          <p>
            0
            表示不限。按首个请求以来的时间及已回报用量在步骤间检查，可能超出预算。费用按填写的单价估算，缺少用量时暂停。调整后可恢复调度。
          </p>
          <button onClick={() => void update('limits')}>保存预算</button>
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
export function useRuns(enabled: boolean) {
  const [rows, set] = useState<RunItem[]>([])
  useEffect(() => {
    if (!enabled) return
    let stop = false,
      timer: number
    async function poll() {
      const list = await api<RunItem[]>('runs').catch(() => null)
      if (stop) return
      if (Array.isArray(list)) set(list)
      timer = window.setTimeout(poll, 2500)
    }
    void poll()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [enabled])
  return { rows, refresh: (next: RunItem) => set((old) => old.map((x) => (x.taskId === next.taskId ? next : x))) }
}

export function RunCenter({ current }: { current: string }) {
  const { rows } = useRuns(true)
  const row = rows.find((item) => item.conversationId === current)
  if (!row?.paused) return null
  return <p role="status">{row.paused} · 当前步骤结束后暂停。请在「任务」里调整预算或恢复调度。</p>
}
