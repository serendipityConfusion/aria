import { useState } from 'react'
import type { FileWritePreview, ProjectStatus } from '@aria/contracts'
import { api } from '../api'
import { WritePreview } from '../Devices'

export function ProjectProgress({ id, status, busy }: { id: string; status: ProjectStatus; busy: boolean }) {
  const [removed, setRemoved] = useState<string[]>([])
  const [preview, setPreview] = useState<{ id: string; value: FileWritePreview }>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const changes = status.changes.filter((c) => !removed.includes(c.id))
  const plan = status.plan
  async function act(change: string, op: 'preview' | 'undo') {
    setError('')
    setPending(true)
    try {
      const value = await api<FileWritePreview>(`conversations/${id}/changes/${change}/${op}`, {})
      if (op === 'preview') setPreview({ id: change, value })
      else {
        setRemoved((list) => [...list, change])
        setPreview(undefined)
      }
    } catch {
      setError(
        op === 'undo'
          ? '无法撤销。请检查文件是否又被修改、目录授权是否有效，以及任务是否已结束。'
          : '无法读取变更，请检查目录授权。',
      )
    } finally {
      setPending(false)
    }
  }
  if (!plan && !changes.length && !status.commands.length) return null
  return (
    <section className="project-progress" aria-label="项目执行">
      {plan && (
        <>
          <strong>
            执行计划 · {plan.completed}/{plan.steps.length}
          </strong>
          <ol>
            {plan.steps.map((step, i) => (
              <li key={i} aria-current={i === plan.completed && busy ? 'step' : undefined}>
                {i < plan.completed ? '✓ ' : ''}
                {step}
              </li>
            ))}
          </ol>
        </>
      )}
      {status.commands.map(({ command, result }, i) => (
        <div key={i}>
          <code>{command}</code>
          <span>{result ?? (busy ? '等待确认或执行中' : '未收到结果')}</span>
        </div>
      ))}
      {!!changes.length && (
        <details open={preview !== undefined || undefined}>
          <summary>{changes.length} 次文件变更</summary>
          {changes.map(({ name, id: change }, i) => (
            <section key={change}>
              <div>
                <button
                  disabled={pending}
                  onClick={() => (preview?.id === change ? setPreview(undefined) : void act(change, 'preview'))}
                >
                  {name} · {preview?.id === change ? '收起差异' : '查看差异'}
                </button>
                {preview?.id === change && changes.findIndex((c) => c.name === name) === i && (
                  <button disabled={busy || pending} onClick={() => void act(change, 'undo')}>
                    {preview.value.before === null ? '撤销新建' : '撤销此次修改'}
                  </button>
                )}
              </div>
              {preview?.id === change && <WritePreview preview={preview.value} />}
            </section>
          ))}
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
