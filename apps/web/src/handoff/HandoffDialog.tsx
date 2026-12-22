import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { useHandoff } from './useHandoff'
import './handoff.css'

export function HandoffDialog({ transfer, source }: { transfer: ReturnType<typeof useHandoff>; source: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  const { draft, busy, error, submitting } = transfer
  if (!draft) return null
  const { proposal, preview } = draft
  const omit = proposal.omit ?? []
  return createPortal(
    <dialog
      ref={ref}
      className="handoff-dialog"
      aria-label="交接预览"
      onCancel={(e) => {
        e.preventDefault()
        transfer.close()
      }}
    >
      <h2>交接预览</h2>
      <div className="handoff-body" aria-busy={busy}>
        <p>
          {proposal.retarget ? '当前对话' : '来源'} · {proposal.from.engine === 'codex' ? 'Codex' : 'Aria 直连'} ·{' '}
          {source}
        </p>
        {preview && (
          <>
            <p>
              接收方 · <strong>{preview.model}</strong> · {preview.recipient}
            </p>
            {proposal.to.effort && <p>推理强度 · {proposal.to.effort}</p>}
            {preview.recipient.startsWith('http:') && <p>此地址使用 HTTP 明文传输。</p>}
            <fieldset disabled={busy}>
              <legend>
                附带内容 · {preview.contextChars} 字{preview.truncated ? ' · 已截断，仅含保留片段' : ''}
              </legend>
              {preview.sections.map(({ id, label }) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={!omit.includes(id)}
                    disabled={!omit.includes(id) && omit.length + 1 === preview.sections.length}
                    onChange={(e) =>
                      void transfer.preview(
                        proposal.to,
                        e.target.checked ? omit.filter((v) => v !== id) : [...omit, id],
                      )
                    }
                  />
                  {label}
                </label>
              ))}
            </fieldset>
            <pre>{preview.text}</pre>
            {preview.stepLimit && <p>来源任务已达到步数上限。请在新对话中重新提出请求，原任务不会继续执行。</p>}
            {preview.running && <p>将等待当前任务结束。新增回答或审批后，需要重新预览。</p>}
            {proposal.retarget ? (
              <p>仅更换当前对话的接收方，保留草稿和上次确认的摘要。</p>
            ) : (
              <p>仅附带上方资料。目录、工具权限、审批、附件和一次性记忆不会转移。原对话和草稿保留为只读。</p>
            )}
          </>
        )}
        {busy && <p role="status">{submitting ? '正在交接…' : '正在生成本机预览…'}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <p>现在不会发送。你发出下一条消息时才会附带这份摘要，首轮暂停自动记忆。</p>
      <footer>
        <button disabled={submitting} onClick={transfer.close}>
          返回
        </button>
        {error && (
          <button disabled={busy} onClick={() => void transfer.preview(proposal.to, omit)}>
            重新预览
          </button>
        )}
        <button
          className="primary"
          disabled={busy || !preview || (!!error && !transfer.retry)}
          onClick={() => void transfer.confirm()}
        >
          {proposal.retarget ? '确认更换接收方' : preview?.running ? '确认排队交接' : '确认交接并打开新对话'}
        </button>
      </footer>
    </dialog>,
    document.body,
  )
}
