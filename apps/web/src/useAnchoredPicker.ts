import { useLayoutEffect, useRef, type RefObject } from 'react'

export function useAnchoredPicker(
  open: boolean,
  search?: RefObject<HTMLInputElement | null>,
  below = false,
  point?: { x: number; y: number },
  alignEnd = false,
) {
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const modal = dialog.current!
    const position = () => {
      if (!trigger.current) return
      const rect = trigger.current.getBoundingClientRect()
      const left = alignEnd ? rect.right - modal.offsetWidth : rect.left
      modal.style.left = Math.max(10, Math.min(point?.x ?? left, innerWidth - modal.offsetWidth - 10)) + 'px'
      if (below || point) {
        modal.style.top =
          Math.max(10, Math.min(point?.y ?? rect.bottom + 8, innerHeight - modal.offsetHeight - 10)) + 'px'
        return
      }
      modal.style.bottom =
        Math.max(10, Math.min(innerHeight - rect.top + 8, innerHeight - modal.offsetHeight - 10)) + 'px'
    }
    modal.showModal()
    position()
    if (!matchMedia('(pointer: coarse)').matches) search?.current?.focus({ preventScroll: true })
    const observer = new ResizeObserver(position)
    observer.observe(modal)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      modal.close()
    }
  }, [open, search, below, point, alignEnd])
  return { dialog, trigger }
}
