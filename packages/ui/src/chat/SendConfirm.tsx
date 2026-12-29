import { backdrop } from '../dialog'
import { useLayoutEffect, useRef } from 'react'
import type { sendImpact } from './task-prompt'

export function SendConfirm({
  impact,
  cancel,
  confirm,
}: {
  impact: NonNullable<ReturnType<typeof sendImpact>>
  cancel: () => void
  confirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current!
    const previous = document.activeElement
    node.showModal()
    return () => {
      node.close()
      if (document.activeElement === document.body && previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className="step-dialog send-confirm"
      aria-label={impact.title}
      aria-describedby="send-impact"
      onCancel={cancel}
      onClick={(event) => {
        if (backdrop(event)) cancel()
      }}
    >
      <h2>{impact.title}</h2>
      <p id="send-impact">{impact.detail}</p>
      <div className="step-actions">
        <button onClick={cancel}>返回编辑</button>
        <button className="primary" onClick={confirm}>
          确认发送
        </button>
      </div>
    </dialog>
  )
}
