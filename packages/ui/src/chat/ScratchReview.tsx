import { useEffect, useState } from 'react'
import type { ScratchBatch, ScratchPreview, ProjectStatus } from '@aria/contracts'
import { api } from '../api'
import { WritePreview } from '../Devices'

export function ScratchReview({
  id,
  batch,
  busy,
  modify,
  update,
}: {
  id: string
  batch: ScratchBatch
  busy: boolean
  modify: boolean
  update: (s: ProjectStatus) => void
}) {
  const [preview, show] = useState<ScratchPreview>()
  const [selected, select] = useState<string[]>([])
  const [parts, setParts] = useState(new Map<string, number[]>())
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const undo = batch.applied
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (!batch.expires) return
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, batch.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [batch.expires])
  if (expired && !pending) return <p role="status">临时差异已过期，未写回。请重新执行并核对最新结果。</p>
  async function act(op: 'preview' | 'apply' | 'undo') {
    if (pending) return
    setPending(true)
    setError('')
    const url = 'conversations/' + encodeURIComponent(id) + '/scratch/' + batch.id + '/' + op
    try {
      if (op === 'preview') {
        const value = await api<ScratchPreview>(url, {})
        select(undo ? value.changes.map((x) => x.name) : [])
        setParts(new Map())
        show(value)
      } else {
        const selections = [...parts].filter(([name]) => selected.includes(name)).map(([name, ids]) => ({ name, ids }))
        update(
          await api<ProjectStatus>(url, { names: selected, confirm: true, ...(selections.length && { selections }) }),
        )
      }
    } catch {
      setError('未确认操作成功。请核对目录授权、文件现状及任务状态，刷新后再试。')
    } finally {
      setPending(false)
    }
  }
  return (
    <section className="approval scratch-review">
      <strong>
        {undo ? '已写回 · 可整批撤销' : '临时副本 · 未写回'} · {batch.count} 个文件
      </strong>
      {batch.expires && (
        <small>请在 {new Date(batch.expires).toLocaleTimeString()} 前确认。仅写回本次勾选项，其他差异将丢弃。</small>
      )}
      {batch.skipped > 0 && <p>另有 {batch.skipped} 项无法预览或超过限制，已跳过。</p>}
      {batch.count > 0 && !preview && (
        <button disabled={pending} onClick={() => void act('preview')}>
          {undo ? '查看撤销差异' : '逐文件查看差异'}
        </button>
      )}
      {preview && (
        <>
          {preview.changes.map((row) => {
            const before = undo ? row.after : row.before,
              after = undo ? row.before : row.after
            return (
              <div key={row.name}>
                <label>
                  <input
                    type="checkbox"
                    disabled={undo || pending || !modify}
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          !!parts.get(row.name)?.length && parts.get(row.name)?.length !== row.hunks?.length
                    }}
                    checked={selected.includes(row.name)}
                    onChange={(e) => {
                      setParts((old) => {
                        const next = new Map(old)
                        next.delete(row.name)
                        return next
                      })
                      select(e.target.checked ? [...selected, row.name] : selected.filter((n) => n !== row.name))
                    }}
                  />
                  <bdi>{row.name}</bdi>
                </label>
                {!!row.hunks?.length && (
                  <details>
                    <summary>
                      {parts.has(row.name) ? '已选 ' + parts.get(row.name)!.length + ' 段' : '逐段选择'} · 共{' '}
                      {row.hunks.length} 段
                    </summary>
                    {row.hunks.map((h, i) => {
                      const ids =
                        parts.get(row.name) ?? (selected.includes(row.name) ? row.hunks!.map((_, index) => index) : [])
                      return (
                        <div key={i}>
                          <label>
                            <input
                              type="checkbox"
                              disabled={undo || pending || !modify}
                              checked={ids.includes(i)}
                              onChange={(e) => {
                                const next = e.target.checked ? [...ids, i] : ids.filter((x) => x !== i)
                                setParts(new Map(parts).set(row.name, next))
                                select([...selected.filter((x) => x !== row.name), ...(next.length ? [row.name] : [])])
                              }}
                            />
                            第 {h.line} 行起
                          </label>
                          <WritePreview preview={{ mode: 'replace', before: h.before, after: h.after }} />
                        </div>
                      )
                    })}
                  </details>
                )}
                {parts.has(row.name) ? (
                  <small>仅写回勾选的段落</small>
                ) : after === null ? (
                  <>
                    <strong>删除文件</strong>
                    <pre className="approval-params">{before}</pre>
                  </>
                ) : (
                  <WritePreview preview={{ mode: before === null ? 'create' : 'replace', before, after }} />
                )}
              </div>
            )
          })}
          <p>
            {busy
              ? '任务结束后可操作。'
              : !undo && !modify
                ? '仅允许修改且成功结束的任务可写回。'
                : undo
                  ? '将恢复整批文件内容。新建的文件会被删除。'
                  : '确认后将修改原目录。请核对勾选的文件，尤其是删除项。撤销删除只恢复文本内容。'}
          </p>
          <button
            disabled={pending || busy || !selected.length || (!undo && !modify)}
            onClick={() => void act(undo ? 'undo' : 'apply')}
          >
            {undo ? '确认整批撤销' : '确认写回'} · {selected.length} 项
          </button>
          <button disabled={pending} onClick={() => show(undefined)}>
            收起
          </button>
        </>
      )}
      {pending && <p role="status">正在核对文件…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
