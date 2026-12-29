import { backdrop, composing } from './dialog'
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
    setOpen,
    undefined,
    below,
    typeof open === 'object' ? open : undefined,
    alignEnd,
  )
  function dismiss() {
    if (!dialog.current?.querySelector('button[aria-busy="true"]')) setOpen(false)
  }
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
            onClose={(e) => {
              if (!e.currentTarget.open) setOpen(false)
            }}
            onKeyDown={(e) => {
              if (composing(e.nativeEvent)) {
                if (e.key === 'Escape') e.preventDefault()
                return
              }
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) || !(e.target instanceof HTMLButtonElement))
                return
              const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')).filter(
                (b) => b.getClientRects().length,
              )
              const i = buttons.indexOf(e.target)
              if (i < 0) return
              e.preventDefault()
              const next =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? buttons.length - 1
                    : (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
              buttons[next]?.focus()
            }}
            onCancel={(e) => {
              e.preventDefault()
              dismiss()
            }}
            onChange={(e) => {
              if (e.target instanceof HTMLSelectElement) setOpen(false)
            }}
            onClick={(e) => {
              if (e.defaultPrevented) return
              if (e.target instanceof Element && e.target.closest('button')) setOpen(false)
              else if (backdrop(e)) dismiss()
            }}
          >
            {children}
          </dialog>,
          document.body,
        )}
    </>
  )
}
