import { useEffect, useState, useMemo } from 'react'
import { projectSearch } from '@aria/contracts/workflows'
import type { Experience } from '@aria/contracts/workflows'

export const categories = ['偏好', '技术栈', '常用命令']
export function ProjectNotes({
  notes,
  note,
  set,
  forget,
  save,
}: {
  notes: Experience[]
  note: string
  set: (id: string) => void
  forget: (id: string) => void
  save: (category: string, text: string) => Promise<boolean>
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
  const [category, categoryChange] = useState('偏好')
  const [text, write] = useState('')
  return (
    <details open={!!note}>
      <summary>
        项目记忆 · 当前项目经验 · {notes.length}
        {note ? ' · 已引用到首阶段' : ''}
      </summary>
      <p>仅保存在本机当前项目。引用后才会随工作流发送，命令不会自动运行。</p>
      <select aria-label="项目记忆类型" value={category} onChange={(e) => categoryChange(e.target.value)}>
        {categories.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
      <textarea
        aria-label="项目记忆内容"
        placeholder="例如，使用 pnpm test 运行测试"
        maxLength={2000}
        value={text}
        onChange={(e) => write(e.target.value)}
      />
      <button
        disabled={!text.trim()}
        onClick={async () => {
          if (await save(category, text)) write('')
        }}
      >
        保存项目记忆
      </button>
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
