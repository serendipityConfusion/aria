import { X } from 'lucide-react'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { backdrop, composing } from './dialog'

export function SettingsDialog({
  title,
  children,
  busy,
  close,
  confirm = false,
}: {
  title: string
  children: ReactNode
  busy: boolean
  close: () => void
  confirm?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="settings-dialog"
      aria-label={title}
      role={confirm ? 'alertdialog' : undefined}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation()
        if (e.repeat || composing(e.nativeEvent)) e.preventDefault()
      }}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
      onClick={(e) => {
        // A stray click must not discard an unfinished form.
        if (confirm && !busy && backdrop(e)) close()
      }}
    >
      <header>
        <h2>{title}</h2>
        <button type="button" aria-label="关闭" disabled={busy} onClick={close}>
          <X />
        </button>
      </header>
      {children}
    </dialog>
  )
}
