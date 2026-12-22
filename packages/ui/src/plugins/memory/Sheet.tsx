import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
export function Sheet({
  title,
  children,
  close,
  busy = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  busy?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog
      className="memory-sheet"
      ref={dialog}
      aria-label={title}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
    >
      <header>
        <h2>{title}</h2>
        <button aria-label="关闭" disabled={busy} onClick={close}>
          <X />
        </button>
      </header>
      {children}
    </dialog>
  )
}
