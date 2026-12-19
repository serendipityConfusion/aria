import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPicker } from './useAnchoredPicker'

export function QuickMenu({
  className,
  label,
  trigger: content,
  disabled,
  below,
  children,
}: {
  className: string
  label: string
  trigger: ReactNode
  disabled?: boolean
  below?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const { dialog, trigger } = useAnchoredPicker(open, undefined, below)
  // The native menu can navigate without clicking the webview backdrop.
  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    const events = ['aria-open-models', 'aria-open-workspace', 'popstate']
    for (const event of events) window.addEventListener(event, close)
    return () => {
      for (const event of events) window.removeEventListener(event, close)
    }
  }, [open])
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {content}
      </button>
      {open &&
        createPortal(
          <dialog
            className="quick-menu"
            aria-label={label}
            ref={dialog}
            onCancel={(e) => {
              e.preventDefault()
              setOpen(false)
            }}
            onChange={(e) => {
              if (e.target instanceof HTMLSelectElement) setOpen(false)
            }}
            onClick={(e) => {
              if (e.target instanceof Element && e.target.closest('button')) setOpen(false)
              else if (e.target === e.currentTarget) {
                const rect = e.currentTarget.getBoundingClientRect()
                if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
                  setOpen(false)
              }
            }}
          >
            {children}
          </dialog>,
          document.body,
        )}
    </>
  )
}
