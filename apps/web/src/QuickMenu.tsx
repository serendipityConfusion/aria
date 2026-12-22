import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPicker } from './useAnchoredPicker'

export function QuickMenu({
  className,
  label,
  trigger: content,
  disabled,
  below,
  alignEnd,
  contextOnParent,
  children,
}: {
  className: string
  label: string
  trigger: ReactNode
  disabled?: boolean
  below?: boolean
  alignEnd?: boolean
  contextOnParent?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState<boolean | { x: number; y: number }>(false)
  const { dialog, trigger } = useAnchoredPicker(
    !!open,
    undefined,
    below,
    typeof open === 'object' ? open : undefined,
    alignEnd,
  )
  useEffect(() => {
    const row = trigger.current?.parentElement
    if (!contextOnParent || !row) return
    const show = (event: MouseEvent) => {
      if (disabled) return
      event.preventDefault()
      setOpen(event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : true)
    }
    row.addEventListener('contextmenu', show)
    return () => row.removeEventListener('contextmenu', show)
  }, [contextOnParent, disabled, trigger])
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
        aria-expanded={!!open}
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
