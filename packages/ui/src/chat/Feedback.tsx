import { type ClipboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { ApiError } from '../api'
import './stability.css'

export type ConnectionIssue = { reason: string; stopped?: boolean } | undefined

export function terminalReadError(error: unknown) {
  return (
    error instanceof ApiError &&
    ['NOT_FOUND', 'WORKSPACE_CHANGED', 'WORKSPACE_EXPIRED', 'FORBIDDEN', 'UNAUTHORIZED'].includes(error.code)
  )
}
export function retryDelay(attempt: number) {
  return Math.min(1600 * 2 ** Math.min(attempt, 4), 20000)
}
export function useNotice() {
  const [notice, set] = useState('')
  const timer = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const notify = useCallback((value: string) => {
    window.clearTimeout(timer.current)
    set(value)
    timer.current = window.setTimeout(() => set(''), 3000)
  }, [])
  return { notice, notify }
}

export function Feedback({
  error,
  clear,
  disconnected,
  retry,
}: {
  error: string
  clear: () => void
  disconnected: ConnectionIssue
  retry: () => void
}) {
  const [restored, set] = useState(false)
  const lost = useRef(false)
  useEffect(() => {
    if (disconnected) {
      lost.current = true
      set(false)
      return
    }
    if (error) {
      lost.current = false
      set(false)
      return
    }
    if (!lost.current) return
    lost.current = false
    set(true)
    const timer = window.setTimeout(() => set(false), 3000)
    return () => clearTimeout(timer)
  }, [disconnected, error])
  return (
    <>
      {disconnected?.stopped ? (
        <div className="sync-notice" role="alert">
          <span>{disconnected.reason}</span>
          <button onClick={retry}>重新读取对话</button>
        </div>
      ) : disconnected ? (
        <div className="sync-notice" role="status">
          <span>{disconnected.reason} 正在重连，草稿已保留。</span>
          <button onClick={retry}>立即重连</button>
        </div>
      ) : (
        restored &&
        !error && (
          <div role="status" className="sync-notice">
            已恢复连接，已同步对话。
          </div>
        )
      )}
      {error && (
        <div className="error" role="alert">
          {error}
          <button onClick={clear} aria-label="关闭错误提示">
            <X />
          </button>
        </div>
      )}
    </>
  )
}

export function guardPaste(e: ClipboardEvent<HTMLTextAreaElement>, warn: (reason: string) => void) {
  const { value, selectionStart, selectionEnd, maxLength } = e.currentTarget
  const pasted = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
  if (value.length - (selectionEnd - selectionStart) + pasted.length <= maxLength) return
  e.preventDefault()
  warn('粘贴后将超过 32,000 字符，原草稿已保留。请分段粘贴或改用文件检索。')
}
