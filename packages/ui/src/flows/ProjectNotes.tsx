import { useEffect, useState, useMemo } from 'react'
import { projectSearch } from '@aria/contracts/workflows'
import type { Experience } from '@aria/contracts/workflows'

export function ProjectNotes({
  notes,
  note,
  set,
  forget,
}: {
  notes: Experience[]
  note: string
  set: (id: string) => void
  forget: (id: string) => void
}) {
  const search = useMemo(() => projectSearch(notes), [notes])
  const [query, find] = useState('')
  const [results, show] = useState<string[]>([])
  useEffect(() => {
    let stale = false
    void search(query).then((ids) => {
      if (!stale) show(ids)
    })
    return () => {
      stale = true
    }
  }, [search, query])
  if (!notes.length) return null
  return (
    <details open={!!note}>
      <summary>
        当前项目经验 · {notes.length}
        {note ? ' · 已引用到首阶段' : ''}
      </summary>
      <input
        aria-label="检索项目经验"
        placeholder="按内容、来源或文件名本机检索"
        value={query}
        onChange={(e) => find(e.target.value)}
      />
      {(query.trim() ? results : notes.map((n) => n.id)).map((id) => {
        const n = notes.find((x) => x.id === id)
        return (
          n && (
            <article key={id}>
              <small>
                来源 · {n.source} · {new Date(n.created).toLocaleString()}
              </small>
              <pre>{n.text}</pre>
              <button onClick={() => set(note === id ? '' : id)}>{note === id ? '取消引用' : '引用到首阶段'}</button>
              <button onClick={() => forget(id)}>删除经验</button>
            </article>
          )
        )
      })}
    </details>
  )
}
