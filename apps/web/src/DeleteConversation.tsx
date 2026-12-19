import { useEffect, useRef, useState } from 'react'
import type { ConversationItem } from '@aria/contracts'
import { ApiError, message, removeConversation } from './api'

export function DeleteConversation({
  item,
  cancel,
  removed,
}: {
  item: ConversationItem
  cancel: () => void
  removed: (id: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  async function confirm() {
    if (busy) return
    setBusy(true)
    setFailure('')
    try {
      await removeConversation(item.conversationId)
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) {
        setFailure(message(error))
        setBusy(false)
        return
      }
    }
    removed(item.conversationId)
  }
  return (
    <dialog
      ref={dialog}
      className="delete-dialog"
      aria-labelledby="delete-title"
      aria-describedby="delete-description"
      onCancel={(e) => {
        if (busy) e.preventDefault()
      }}
      onClose={cancel}
    >
      <h2 id="delete-title">删除这段对话？</h2>
      <p className="delete-title">{item.title}</p>
      <p id="delete-description">
        将停止这段对话的任务，永久删除消息、摘要和工具调用明细。仅保留脱敏审计记录。此操作无法撤销。
      </p>
      {failure && (
        <p className="error" role="alert">
          {failure}
        </p>
      )}
      <div>
        <button disabled={busy} onClick={() => dialog.current?.close()}>
          取消
        </button>
        <button className="primary" disabled={busy} onClick={() => void confirm()}>
          {busy ? '正在删除…' : '确认删除'}
        </button>
      </div>
    </dialog>
  )
}
