import { useState } from 'react'
import type { ProjectStatus } from '@aria/contracts'
import { api } from '../api'
export function ProjectGuide({
  id,
  taskId,
  version,
  status,
}: {
  id: string
  taskId: string
  version: number
  status: ProjectStatus
}) {
  const [saved, setSaved] = useState(status.guidance)
  const [open, toggle] = useState(false)
  const [note, setNote] = useState(saved?.note ?? '')
  const [draft, setSteps] = useState<string>()
  const steps = draft ?? (saved?.steps?.length ? saved.steps : (status.plan?.steps ?? [])).join('\n')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  async function save() {
    if (busy) return
    setBusy(true)
    setError(false)
    try {
      const value = await api<NonNullable<ProjectStatus['guidance']>>(
        'conversations/' + encodeURIComponent(id) + '/guidance',
        {
          taskId,
          version,
          previous: saved?.id ?? '',
          steps: steps
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
          note: note.trim(),
        },
      )
      setSaved(value)
      toggle(false)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="project-guide" open={open} onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>{saved ? '已保存后续要求 · 查看或调整' : '调整计划与后续要求'}</summary>
      <p>发送给当前模型，从下一次决策生效。已派发的操作会继续，权限范围保持不变。要立即中止请使用停止。</p>
      <label>
        步骤 · 每行一项，最多 10 项<textarea rows={4} value={steps} onChange={(e) => setSteps(e.target.value)} />
      </label>
      <label>
        补充要求
        <textarea rows={2} maxLength={1200} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <button disabled={busy || (!steps.trim() && !note.trim())} onClick={() => void save()}>
        {busy ? '保存中…' : '更新后续步骤'}
      </button>
      {error && <p role="alert">任务或计划可能已变化，请刷新核对。每步限 120 字。</p>}
    </details>
  )
}
