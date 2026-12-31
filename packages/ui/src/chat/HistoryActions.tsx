import { composing, backdrop } from '../dialog'
import { useEffect, useRef, useState } from 'react'
import { Star, StarOff, Archive, ArchiveRestore, Pencil, Trash2 } from 'lucide-react'
import type { ConversationItem, CodexSummary, CodexSnapshot } from '@aria/contracts'
import { maxConversationTitle, type HistoryChange } from '@aria/contracts/history'
import { previous, readSegments } from '../handoff/segments'
import { api, ApiError, message, removeConversation } from '../api'

type HistoryItem = ConversationItem | CodexSummary
export type HistoryAction = { item: HistoryItem; kind: 'rename' | 'delete' }
export type HistoryControls = {
  favorites: { has: (row: HistoryItem) => boolean; toggle: (row: HistoryItem) => void; temporary: boolean }
  edit: (action: HistoryAction) => void
  archive: (item: HistoryItem) => Promise<void>
}

export function organize(item: HistoryItem, change: HistoryChange) {
  return 'id' in item
    ? api('agent/history', { id: item.id, change })
    : api('conversations/' + encodeURIComponent(item.conversationId) + '/history', change)
}

export function HistoryActions({
  item,
  controls,
  disabled,
}: {
  item: HistoryItem
  controls: HistoryControls
  disabled: boolean
}) {
  const starred = controls.favorites.has(item)
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState(false)
  const locked = item.handoffs?.some(
    (h) =>
      h.delivery === 'unknown' ||
      (h.status === 'departed' &&
        ('id' in item
          ? h.from?.engine === 'codex' && h.from.conversationId === item.id
          : h.from?.engine === 'direct' && h.from.conversationId === item.conversationId)),
  )
  disabled =
    disabled ||
    pending ||
    !!item.handoffs?.some((h) => h.status === 'pending' || h.status === 'departing' || h.delivery === 'bound')
  return (
    <>
      <button disabled={disabled || locked} onClick={() => controls.edit({ item, kind: 'rename' })}>
        <Pencil />
        重命名
      </button>
      <button disabled={pending} onClick={() => controls.favorites.toggle(item)}>
        {starred ? <StarOff /> : <Star />}
        {starred ? '取消收藏对话' : '收藏对话'}
      </button>
      <button
        className="archive-chat"
        disabled={disabled || locked}
        aria-busy={pending}
        onClick={async (event) => {
          event.preventDefault()
          const menu = event.currentTarget.closest('dialog')
          setFailure('')
          setPending(true)
          try {
            await controls.archive(item)
            menu?.close()
          } catch (error) {
            setFailure(message(error))
            setPending(false)
          }
        }}
      >
        {item.archived ? <ArchiveRestore /> : <Archive />}
        {pending ? (item.archived ? '正在取消归档…' : '正在归档…') : item.archived ? '取消归档' : '归档对话'}
      </button>
      {failure && (
        <div className="menu-info" role="alert">
          {failure}
        </div>
      )}
      <hr />
      <button className="remove-chat" disabled={disabled} onClick={() => controls.edit({ item, kind: 'delete' })}>
        <Trash2 />
        删除对话
      </button>
    </>
  )
}

export function HistoryDialog({
  action,
  cancel,
  done,
}: {
  action: HistoryAction
  cancel: () => void
  done: (action: HistoryAction, removedSegments?: string[]) => void
}) {
  const { item, kind } = action
  const rename = kind === 'rename'
  const agent = 'id' in item ? item : undefined
  const dialog = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(() => item.title.replace(/\s+/g, ' ').trim())
  const incoming = previous(
    item.handoffs,
    'id' in item
      ? { engine: 'codex', conversationId: item.id }
      : { engine: 'direct', conversationId: item.conversationId },
  )
  const [earlier, setEarlier] = useState<{ id: string; revision?: number }[]>()
  useEffect(() => {
    if (rename || !incoming) return
    let closed = false
    void readSegments(incoming, () => closed, false).then(
      (segments) => {
        if (!closed)
          setEarlier(
            segments.reverse().map(({ view, id }) => ('entries' in view ? { id, revision: view.revision } : { id })),
          )
      },
      () => {
        if (!closed) setFailure('无法核对交接前的记录，请重新打开对话。')
      },
    )
    return () => {
      closed = true
    }
  }, [rename, incoming])
  const [revision, setRevision] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
    field.current?.select()
  }, [])
  useEffect(() => {
    if (rename || !agent) return
    // Confirm against the version seen on opening, never a newer turn.
    let closed = false
    void api<CodexSnapshot>('agent/poll', { id: agent.id }).then(
      (s) => {
        if (closed) return
        if (s.title !== agent.title) setFailure('对话名称已更改，请重新选择。')
        else setRevision(s.revision)
      },
      (e) => {
        if (closed) return
        if (e instanceof ApiError && e.code === 'NOT_FOUND') done(action)
        else setFailure(message(e))
      },
    )
    return () => {
      closed = true
    }
  }, [agent, rename, action, done])
  const disabled =
    busy ||
    (rename
      ? !title.trim() || title.trim().length > maxConversationTitle
      : (!!agent && revision === undefined) || (!!incoming && !earlier))
  async function confirm() {
    if (disabled) return
    setBusy(true)
    setFailure('')
    try {
      if (rename) await organize(item, { title: title.trim() })
      else if ('id' in item) await api('agent/remove', { id: item.id, confirm: true, revision })
      else await removeConversation(item.conversationId)
    } catch (error) {
      if (rename || !(error instanceof ApiError && error.code === 'NOT_FOUND')) {
        setFailure(message(error))
        setBusy(false)
        return
      }
    }
    // Delete newest first. If a later removal fails, the remaining history
    // becomes visible again instead of being left hidden behind a missing link.
    for (const part of earlier ?? []) {
      try {
        if (part.revision === undefined) await removeConversation(part.id)
        else await api('agent/remove', { id: part.id, confirm: true, revision: part.revision })
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') continue
        setFailure('部分交接记录未删除，请重新打开对话核对。')
        setBusy(false)
        window.dispatchEvent(new Event('handoff-changed'))
        window.dispatchEvent(new Event('codex-changed'))
        return
      }
    }
    done(
      action,
      earlier?.map((part) => (part.revision === undefined ? 'direct:' : 'codex:') + part.id),
    )
  }
  return (
    <dialog
      ref={dialog}
      className="history-dialog"
      aria-labelledby="history-title"
      aria-describedby={rename ? undefined : 'delete-description'}
      onCancel={(e) => {
        if (busy) e.preventDefault()
      }}
      onClick={(e) => {
        if (!busy && backdrop(e)) e.currentTarget.close()
      }}
      onClose={cancel}
    >
      <h2 id="history-title">{rename ? '重命名对话' : '删除这段对话？'}</h2>
      {rename ? (
        <input
          aria-label="对话名称"
          ref={field}
          maxLength={maxConversationTitle}
          value={title}
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composing(e.nativeEvent)) void confirm()
          }}
        />
      ) : (
        <>
          <p className="delete-title">{item.title}</p>
          <p id="delete-description">
            {agent
              ? '将永久删除 Aria 中的对话记录。Codex 自身的历史和工作区文件会保留。此操作无法撤销。'
              : '将停止这段对话的任务，永久删除消息、摘要和工具调用明细。仅保留脱敏审计记录。此操作无法撤销。'}
            {incoming && <small>包含交接前的所有消息与调用记录。Codex 自身的历史和工作区文件会保留。</small>}
            {item.handoffs?.some((h) => h.awaitingMessage) && <small>删除会同时丢弃尚未发送的交接摘要。</small>}
            {agent?.scratch && <small>工作区 · {agent.path}</small>}
          </p>
        </>
      )}
      {!rename && disabled && !busy && !failure && <p role="status">正在核对对话记录…</p>}
      {failure && (
        <p className="error" role="alert">
          {failure}
        </p>
      )}
      <div aria-live="polite">
        <button disabled={busy} onClick={() => dialog.current?.close()}>
          取消
        </button>
        <button className="primary" disabled={disabled} onClick={() => void confirm()}>
          {rename ? (busy ? '正在保存…' : '保存') : busy ? '正在删除…' : '确认删除'}
        </button>
      </div>
    </dialog>
  )
}
