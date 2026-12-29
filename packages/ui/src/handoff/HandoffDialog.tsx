import { composing } from '../dialog'
import { useEffect, useRef } from 'react'
import type { useHandoff } from './useHandoff'
import './handoff.css'

export function HandoffDialog({ transfer, source }: { transfer: ReturnType<typeof useHandoff>; source: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !composing(event) && !document.querySelector('dialog:modal')) transfer.close()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [])
  const { draft, busy, error, submitting } = transfer
  if (!draft) return null
  const { proposal, preview } = draft
  const omit = proposal.omit ?? []
  return (
    <dialog
      open
      tabIndex={-1}
      ref={ref}
      className="handoff-dialog"
      aria-label="交接预览"
      onCancel={(e) => {
        e.preventDefault()
        transfer.close()
      }}
    >
      <div className="handoff-body" aria-busy={busy}>
        {preview && (
          <>
            <p>
              接收方 · <strong>{preview.model}</strong> · {preview.recipient}
            </p>
            {proposal.to.effort && <p>推理强度 · {proposal.to.effort}</p>}
            {preview.recipient.startsWith('http:') && <p>此地址使用 HTTP 明文传输。</p>}
            {preview.scope && (
              <section className="handoff-scope" aria-label="交接后的任务范围">
                <strong>交接后的任务范围</strong>
                <p>
                  Aria 文件工具 ·{' '}
                  {
                    {
                      selected: '沿用以下目录，读取的内容可能发送给接收方',
                      disabled: '不读取文件',
                      revoked: '授权已失效，需重新授权',
                      unset: '未选择目录',
                    }[preview.scope.state]
                  }
                </p>
                {preview.scope.directories.map(({ alias, path }, i) => (
                  <div key={i}>
                    {alias}
                    {path && '/' + path}
                  </div>
                ))}
                {preview.scope.state === 'selected' && (
                  <p>
                    当前启用 ·{' '}
                    {preview.scope.tools.map((t) => (t === 'files.read' ? '读取' : '搜索')).join('、') ||
                      '无可用文件工具'}
                  </p>
                )}
                {preview.scope.target === 'direct' ? (
                  <p>
                    新任务默认只读。
                    {preview.scope.state === 'selected' && preview.scope.tools.length !== 2
                      ? '写入需启用读取和搜索，并选择「允许修改」。'
                      : '写入需选择「允许修改」。'}
                    {preview.scope.directories.length === 1
                      ? '运行离线测试需启用读取，并选择「只测试」或「允许修改」。'
                      : '仅授权一个目录时可运行项目测试。'}
                  </p>
                ) : (
                  <>
                    <p>Codex 使用独立工作目录，不转移原项目。原生命令不受上述目录限制。</p>
                    <p>
                      {preview.scope.target === 'codex-read-only'
                        ? '只读沙箱可运行查询命令，禁止写入。'
                        : '工作区可写，可在沙箱内运行命令。'}
                    </p>
                  </>
                )}
                <p>原任务的审批不沿用。</p>
              </section>
            )}
            <details>
              <summary>
                查看摘要 · {preview.contextChars} 字{preview.truncated ? ' · 已截断' : ''}
              </summary>
              <p>
                {proposal.retarget ? '当前对话' : '来源'} · {proposal.from.engine === 'codex' ? 'Codex' : 'Aria 直连'} ·{' '}
                {source}
              </p>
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
            </details>
            {preview.stepLimit && <p>已达步数上限，交接后请手动继续。</p>}
            {preview.running && <p>将等待当前任务结束。新增回答或审批后，需要重新预览。</p>}
          </>
        )}
        {busy && <p role="status">{submitting ? '正在交接…' : '正在生成本机预览…'}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <p>
        {proposal.retarget
          ? '保留已选摘要。'
          : preview?.scope || !preview
            ? ''
            : '自动沿用当前目录授权，后续读取的文件内容可能发送给接收方。'}
        现在不会发送，下条消息附带摘要，首轮暂停自动记忆。
      </p>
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
          {proposal.retarget ? '确认更换接收方' : preview?.running ? '确认排队交接' : '确认交接'}
        </button>
      </footer>
    </dialog>
  )
}
