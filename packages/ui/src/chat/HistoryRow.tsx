import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

// Keep a measured slot for each old row. Only the nearby rows mount Markdown,
// controls and trace summaries. A trace jump can focus the slot before it mounts.
const listeners = new WeakMap<Element, (visible: boolean) => void>()
export function revealRow(node: Element) {
  listeners.get(node)?.(true)
}
const observers = new WeakMap<Element, IntersectionObserver>()
function observe(node: HTMLElement, update: (visible: boolean) => void) {
  const root = node.closest('.dialog') ?? document.documentElement
  let observer = observers.get(root)
  if (!observer) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting)
      },
      { root, rootMargin: '800px 0px' },
    )
    observers.set(root, observer)
  }
  listeners.set(node, update)
  observer.observe(node)
  return () => {
    listeners.delete(node)
    observer.unobserve(node)
  }
}

export function HistoryRow({
  findId,
  defer,
  turn,
  children,
}: {
  findId: string
  defer: boolean
  turn?: string | undefined
  children: () => ReactNode
}) {
  const slot = useRef<HTMLDivElement>(null)
  const height = useRef(124)
  const [visible, show] = useState(false)
  const [focused, focus] = useState(false)
  const mounted = !defer || visible || focused
  useLayoutEffect(() => {
    if (!defer || !slot.current) return
    const node = slot.current
    if (typeof IntersectionObserver === 'undefined') {
      show(true)
      return
    }
    return observe(node, show)
  }, [defer])
  useLayoutEffect(() => {
    const node = slot.current
    if (!mounted || !node || !defer) return
    const measure = () => {
      if (node.offsetHeight) height.current = node.offsetHeight
    }
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(node)
    return () => resize.disconnect()
  }, [mounted, defer])
  if (!defer) return <>{children()}</>
  return (
    <div
      ref={slot}
      className="history-slot"
      data-find={mounted ? undefined : findId}
      data-turn={mounted ? undefined : turn}
      style={mounted ? undefined : { height: height.current }}
      onFocus={() => focus(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) focus(false)
      }}
    >
      {mounted && children()}
    </div>
  )
}
