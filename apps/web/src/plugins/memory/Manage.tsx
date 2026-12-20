import { useMemo, useState } from 'react'
import type { PersonalImport, PersonalItem } from '@aria/contracts'
import {
  personalBatch,
  personalBytes,
  personalCapacity,
  personalMaxChars,
  previewImports,
  splitPersonalFile,
} from '@aria/contracts/personal'
import { message } from '../../api'
import { Sheet } from './Sheet'
import { ref, type Personal } from './useMemoryPlugin'

type Props = { personal: Personal; close: () => void }
type Candidate = PersonalImport & { selected: boolean; duplicate: boolean }
export function ImportSheet({ personal, close, usedBytes }: Props & { usedBytes: number }) {
  const [entries, setEntries] = useState<Candidate[]>([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const selected = useMemo(
    () => entries.filter((i) => i.selected).map(({ title, text }) => ({ title, text })),
    [entries],
  )
  const quota = useMemo(
    () => previewImports(personal.items, selected, usedBytes),
    [personal.items, selected, usedBytes],
  )
  const full = quota.bytes > personalBytes || quota.count > personalCapacity
  const invalid = selected.some((i) => !i.text.trim() || i.text.length > personalMaxChars)
  async function choose(files: File[]) {
    if (!files.length) return
    setBusy(true)
    setFailure('')
    setEntries([])
    try {
      const input = files.filter((file) => /\.(txt|md)$/i.test(file.name))
      if (input.length > personalBatch || input.reduce((n, f) => n + f.size, 0) > personalBytes)
        throw Error('PERSONAL_BATCH')
      const seen = new Set(personal.items.map((i) => i.text.trim()))
      const candidates: Candidate[] = []
      for (const file of input) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
        for (const item of splitPersonalFile(file.webkitRelativePath || file.name, text)) {
          if (candidates.length >= personalBatch) throw Error('PERSONAL_BATCH')
          const duplicate = seen.has(item.text)
          candidates.push({ ...item, duplicate, selected: !duplicate })
          seen.add(item.text)
        }
      }
      if (!candidates.length) setFailure('没有找到非空的 .md 或 .txt 文本。')
      setEntries(candidates)
    } catch (e) {
      setFailure(
        e instanceof Error && e.message === 'PERSONAL_BATCH'
          ? '一次最多选择 100 个文本文件、100 段、10 MB，请分批导入。'
          : '无法读取所选文件，请检查是否为 UTF-8 纯文本。',
      )
    } finally {
      setBusy(false)
    }
  }
  async function save() {
    setBusy(true)
    try {
      await personal.change({ action: 'import', entries: selected })
      close()
    } catch (e) {
      setFailure(message(e))
      setBusy(false)
    }
  }
  return (
    <Sheet title="导入个人记忆" close={close} busy={busy}>
      <p>
        只在这台 Mac 读取你选择的 .md、.txt 文件，按空行和 Markdown
        标题分段。仅勾选的内容会保存到知识库，保留文件名和导入时的内容，不自动附带。
      </p>
      <div className="memory-pickers">
        {['选择文件', '选择文件夹'].map((name, index) => (
          <label key={name}>
            {name}
            <input
              type="file"
              aria-label={name}
              disabled={busy}
              multiple
              accept=".md,.txt"
              {...(index ? { webkitdirectory: '' } : {})}
              onChange={(e) => {
                void choose(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />
          </label>
        ))}
      </div>
      {!!entries.length && (
        <>
          <label className="memory-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={selected.length === entries.length}
              onChange={(e) => setEntries(entries.map((i) => ({ ...i, selected: e.target.checked })))}
            />
            全选 {entries.length} 段
          </label>
          <div className="memory-import-list">
            {entries.map((entry, index) => {
              const edit = (value: Partial<Candidate>) =>
                setEntries(entries.map((item, n) => (n === index ? { ...item, ...value } : item)))
              return (
                <div key={index}>
                  <label className="memory-check">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={entry.selected}
                      onChange={(e) => edit({ selected: e.target.checked })}
                    />
                    {entry.title} {entry.duplicate && '· 与已有内容重复'}
                  </label>
                  <textarea
                    aria-label={'预览第 ' + (index + 1) + ' 段'}
                    disabled={busy}
                    value={entry.text}
                    onChange={(e) => edit({ text: e.target.value, duplicate: false })}
                  />
                </div>
              )
            })}
          </div>
          <p>
            导入后 {quota.count} / {personalCapacity} 条 · {(quota.bytes / 1000000).toFixed(2)} / 10 MB
          </p>
          {full && <p role="alert">超过记忆配额，请减少选择或精简内容。</p>}
          {invalid && <p role="alert">每段须为 1 至 {personalMaxChars} 字。</p>}
        </>
      )}
      {failure && <p role="alert">{failure}</p>}
      <footer>
        <button disabled={busy} onClick={close}>
          取消
        </button>
        <button className="memory-primary" disabled={busy || !selected.length || full || invalid} onClick={save}>
          保存 {selected.length} 条
        </button>
      </footer>
    </Sheet>
  )
}

export function BatchSheet({
  personal,
  close,
  action,
  picked,
}: Props & { action: 'merge' | 'deleteMany'; picked: PersonalItem[] }) {
  const [items] = useState(picked)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [text, setText] = useState([...new Set(items.map((i) => i.text))].join('\n'))
  const tags = [...new Set(items.flatMap((i) => i.tags ?? []))]
  const [labels, setLabels] = useState(tags.join('，'))
  const mergedTags = [
    ...new Set(
      labels
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ]
  const merge = action === 'merge'
  async function save() {
    setBusy(true)
    const refs = items.map(ref)
    try {
      await personal.change(
        merge
          ? { action: 'merge', refs, entry: { text, tags: mergedTags, kind: items[0]!.kind, pinned: false } }
          : { action: 'deleteMany', refs },
      )
      close()
    } catch (e) {
      setFailure(message(e))
      setBusy(false)
    }
  }
  return (
    <Sheet title={(merge ? '合并' : '删除') + ' ' + items.length + ' 条记忆？'} close={close} busy={busy}>
      {merge ? (
        <>
          <p>保留第一条的分类及各条来源。合并后仅保存在本机，不再随消息附带。</p>
          <textarea aria-label="合并内容" value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
          <label className="memory-kind">
            标签
            <input value={labels} disabled={busy} onChange={(e) => setLabels(e.target.value)} />
          </label>
          <small>
            {text.length} / {personalMaxChars} 字 · {mergedTags.length} / 12 个标签
          </small>
          {mergedTags.some((tag) => tag.length > 32) && <p role="alert">每个标签不超过 32 字。</p>}
        </>
      ) : (
        <p>仅删除本机记忆，无法撤销。原对话和已发送的历史不会一同删除。</p>
      )}
      <details open={!merge}>
        <summary>查看选中内容</summary>
        {items.map((i) => (
          <p key={i.id}>{i.text}</p>
        ))}
      </details>
      {failure && <p role="alert">{failure}</p>}
      <footer>
        <button disabled={busy} onClick={close}>
          取消
        </button>
        <button
          className="memory-primary"
          disabled={
            busy ||
            (merge &&
              (!text.trim() ||
                text.length > personalMaxChars ||
                mergedTags.length > 12 ||
                mergedTags.some((tag) => tag.length > 32)))
          }
          onClick={save}
        >
          确认{merge ? '合并' : '删除'}
        </button>
      </footer>
    </Sheet>
  )
}
