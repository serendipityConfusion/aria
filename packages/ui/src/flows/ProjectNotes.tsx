import { useEffect, useState, useMemo, useRef } from 'react'
import { projectSearch } from '@aria/contracts/workflows'
import type { Experience } from '@aria/contracts/workflows'

export const categories = ['偏好', '技术栈', '常用命令']
export function ProjectNotes({
  expanded,
  directory,
  notes,
  note,
  set,
  forget,
  save,
  edit,
  quote,
}: {
  expanded: boolean
  directory: string
  edit: (id: string, text: string) => Promise<boolean>
  quote: (id: string, keepOpen: boolean) => void
  notes: Experience[]
  note: string
  set: (id: string) => void
  forget: (id: string) => void
  save: (category: string, text: string) => Promise<boolean>
}) {
  const editor = useRef<HTMLTextAreaElement>(null)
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
  const [filter, filterBy] = useState('')
  const [editing, change] = useState<{ id: string; text: string }>()
  useEffect(() => {
    editor.current?.focus()
  }, [editing?.id])
  const byId = new Map(notes.map((n) => [n.id, n]))
  const visible = (query.trim() ? results : notes.map((n) => n.id)).filter((id) => {
    const n = byId.get(id)
    return n && (!filter || (categories.includes(n.source) ? n.source : '工作流阶段') === filter)
  })
  const selected = byId.get(note)
  const [creating, create] = useState(false)
  const [category, categoryChange] = useState('偏好')
  const [text, write] = useState('')
  return (
    <details className="project-notes" open={expanded}>
      <summary>
        项目记忆 · 当前项目经验 · {notes.length}
        {note ? ' · 已引用到首阶段' : ''}
      </summary>
      <div className="flow-row">
        <strong>{directory}</strong>
        {!!notes.length && (
          <button disabled={!!editing} aria-expanded={creating} onClick={() => create(!creating)}>
            {creating ? '收起填写区' : '新增记忆'}
          </button>
        )}
      </div>
      <small>仅在本机保存。追加到草稿或引用到首阶段后，仍需确认发送。</small>
      {(!notes.length || creating) && (
        <>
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
            disabled={!!editing || !text.trim()}
            onClick={async () => {
              if (await save(category, text)) {
                write('')
                create(false)
                filterBy('')
                find('')
              }
            }}
          >
            保存项目记忆
          </button>
        </>
      )}
      <div className="flow-row">
        <select
          disabled={!!editing}
          aria-label="筛选项目记忆来源"
          value={filter}
          onChange={(e) => filterBy(e.target.value)}
        >
          <option value="">全部来源</option>
          {[...categories, '工作流阶段'].map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <input
          disabled={!!editing}
          aria-label="检索项目经验"
          placeholder="按内容、来源或文件名本机检索"
          value={query}
          onChange={(e) => find(e.target.value)}
        />
        {(filter || query) && (
          <button
            disabled={!!editing}
            onClick={() => {
              filterBy('')
              find('')
            }}
          >
            清除筛选
          </button>
        )}
      </div>
      {!!(filter || query.trim()) && (
        <small role="status">{visible.length ? '匹配 ' + visible.length + ' 条' : '没有匹配的项目记忆。'}</small>
      )}
      {selected && (
        <div className="flow-row">
          <strong>首阶段已引用 · {selected.source}</strong>
          <small>
            {selected.text.slice(0, 80)}
            {selected.text.length > 80 ? '…' : ''}
          </small>
          <button onClick={() => set('')}>取消引用</button>
        </div>
      )}
      {visible.map((id) => {
        const n = byId.get(id)!
        const limit = categories.includes(n.source) ? 2000 : 32000
        return (
          <article key={id}>
            <small>
              来源 · {n.source} · {new Date(n.edited ?? n.created).toLocaleString()}
              {n.edited ? ' · 已编辑' : ''}
            </small>
            {editing?.id === id ? (
              <>
                <textarea
                  ref={editor}
                  aria-label="编辑项目记忆内容"
                  rows={5}
                  value={editing.text}
                  maxLength={limit}
                  onChange={(e) => change({ id, text: e.target.value })}
                />
                <small>
                  {editing.text.length} / {limit} · 保存后需重新引用，已有任务的副本保持不变。
                </small>
                <div className="flow-row">
                  <button onClick={() => change(undefined)}>取消编辑</button>
                  <button
                    className="primary"
                    disabled={!editing.text.trim() || editing.text.trim() === n.text}
                    onClick={async () => {
                      if (await edit(id, editing.text)) change(undefined)
                    }}
                  >
                    保存修改
                  </button>
                </div>
              </>
            ) : (
              <>
                <pre>{n.text}</pre>
                <div className="flow-row note-actions">
                  <button disabled={!!editing} onClick={() => quote(id, !!text)}>
                    追加到对话草稿
                  </button>
                  <button disabled={!!editing || note === id} onClick={() => set(id)}>
                    {note === id ? '已引用到首阶段' : '引用到首阶段'}
                  </button>
                  <button disabled={!!editing} onClick={() => change({ id, text: n.text })}>
                    编辑记忆
                  </button>
                  <button disabled={!!editing} onClick={() => forget(id)}>
                    删除经验
                  </button>
                </div>
              </>
            )}
          </article>
        )
      })}
    </details>
  )
}
