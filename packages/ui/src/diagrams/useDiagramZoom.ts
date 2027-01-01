import { useCallback, useLayoutEffect, useRef, useState } from 'react'

type Point = { x: number; y: number }
type Gesture = Event & { scale: number; clientX?: number; clientY?: number }
const fraction = (v: number) => Math.max(0, Math.min(1, v))

export function useDiagramZoom() {
  const pane = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const [scale, setScale] = useState(1)
  // Several native pinch events can arrive before React commits the next width.
  const requested = useRef(1)
  const anchor = useRef<(Point & { u: number; v: number }) | undefined>(undefined)
  const zoom = useCallback((value: number, point?: Point) => {
    const next = Math.max(0.5, Math.min(16, value))
    if (!Number.isFinite(next) || next === requested.current) return
    const box = pane.current!.getBoundingClientRect()
    const img = image.current!.getBoundingClientRect()
    const { x, y } = point ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    anchor.current =
      img.width && img.height
        ? { x, y, u: fraction((x - img.left) / img.width), v: fraction((y - img.top) / img.height) }
        : undefined
    requested.current = next
    setScale(next)
  }, [])

  useLayoutEffect(() => {
    const pos = anchor.current
    if (!pos) return
    anchor.current = undefined
    // Account for auto margins disappearing as the image outgrows the viewport.
    const img = image.current!.getBoundingClientRect()
    pane.current!.scrollBy(img.left + img.width * pos.u - pos.x, img.top + img.height * pos.v - pos.y)
  }, [scale])

  useLayoutEffect(() => {
    const node = pane.current!
    let pinch: { start: number; point: Point | undefined } | undefined
    function wheel(e: WheelEvent) {
      if (!e.ctrlKey) return // Ordinary two-finger scrolling pans the viewport.
      e.preventDefault()
      if (pinch) return
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? node.clientHeight : 1
      zoom(requested.current * Math.exp((-e.deltaY * unit) / 100), { x: e.clientX, y: e.clientY })
    }
    function gesture(e: Event) {
      e.preventDefault()
      if (e.type === 'gestureend') {
        pinch = undefined
        return
      }
      const { clientX, clientY, scale } = e as Gesture
      if (e.type === 'gesturestart') {
        const box = node.getBoundingClientRect()
        const point =
          clientX !== undefined &&
          clientY !== undefined &&
          clientX >= box.left &&
          clientX <= box.right &&
          clientY >= box.top &&
          clientY <= box.bottom
            ? { x: clientX, y: clientY }
            : undefined
        pinch = { start: requested.current, point }
      } else if (pinch && scale > 0) {
        // WebKit reports a cumulative multiplier relative to gesturestart.
        zoom(pinch.start * scale, pinch.point)
      }
    }
    const gestures = ['gesturestart', 'gesturechange', 'gestureend']
    node.addEventListener('wheel', wheel, { passive: false })
    for (const event of gestures) node.addEventListener(event, gesture, { passive: false })
    return () => {
      node.removeEventListener('wheel', wheel)
      for (const event of gestures) node.removeEventListener(event, gesture)
    }
  }, [zoom])

  return { pane, image, scale, zoom }
}
