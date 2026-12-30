import { useMemo, useState } from 'react'
import type { ScratchChange } from '@aria/contracts'
import { hunks } from '@aria/contracts/hunks'
import { WritePreview } from '../Devices'
function changeLabel(row: ScratchChange, changes: ScratchChange[]) {
  const text = row.after ?? row.before
  if (text && (row.after === null || row.before === null)) {
    const created = changes.filter((x) => x.before === null && x.after === text)
    const deleted = changes.filter((x) => x.after === null && x.before === text)
    if (created.length === 1 && deleted.length === 1)
      return row.after === null ? '改名为 ' + created[0]!.name : '原名 ' + deleted[0]!.name
  }
  return row.after === null ? '删除' : row.before === null ? '新增' : '修改'
}
function Difference({ file }: { file: ScratchChange }) {
  const [full, setFull] = useState(false)
  const parts = useMemo(() => hunks(file), [file])
  if (file.after === null)
    return (
      <pre>
        <del>{file.before}</del>
      </pre>
    )
  if (file.before === null)
    return (
      <pre>
        <ins>{file.after}</ins>
      </pre>
    )
  if (!parts.length) return <WritePreview preview={{ mode: 'replace', before: file.before, after: file.after }} />
  return (
    <section className="write-preview">
      <button type="button" onClick={() => setFull(!full)}>
        {full ? '查看差异' : '查看完整新内容'}
      </button>
      {full ? (
        <pre>{file.after}</pre>
      ) : (
        <pre aria-label="内容差异">
          {parts.map((part) => (
            <span key={part.line}>
              第 {part.line} 行起{'\n'}
              {part.before && <del>{part.before}</del>}
              {part.after && <ins>{part.after}</ins>}
            </span>
          ))}
        </pre>
      )}
    </section>
  )
}
export function ChangeBrowser({ changes }: { changes: ScratchChange[] }) {
  const [query, filter] = useState('')
  const [name, select] = useState('')
  const rows = changes.filter((x) => x.name.toLowerCase().includes(query.trim().toLowerCase()))
  const index = Math.max(
    0,
    rows.findIndex((x) => x.name === name),
  )
  const file = rows[index]
  return (
    <section className="change-browser" aria-label="逐文件差异">
      {changes.length > 1 && (
        <input
          type="search"
          aria-label="筛选变更文件"
          placeholder="按路径筛选文件"
          value={query}
          onChange={(e) => filter(e.target.value)}
        />
      )}
      <div className="work-tree">
        {rows.map((x) => (
          <button key={x.name} type="button" aria-pressed={x === file} onClick={() => select(x.name)}>
            <bdi>{x.name}</bdi> · {changeLabel(x, changes)}
          </button>
        ))}
      </div>
      {!file ? (
        <p>没有匹配的文件</p>
      ) : (
        <>
          {rows.length > 1 && (
            <div className="work-actions">
              <button type="button" disabled={!index} onClick={() => select(rows[index - 1]!.name)}>
                上一文件
              </button>
              <span>
                {index + 1} / {rows.length}
              </span>
              <button type="button" disabled={index === rows.length - 1} onClick={() => select(rows[index + 1]!.name)}>
                下一文件
              </button>
            </div>
          )}
          <strong>
            <bdi>{file.name}</bdi>
          </strong>
          <Difference key={file.name} file={file} />
        </>
      )}
    </section>
  )
}
