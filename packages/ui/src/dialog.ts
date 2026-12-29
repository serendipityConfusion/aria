import type { MouseEvent } from 'react'

// 组字结束的同一次按键在 WebKit 中可能只保留 229。
export function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}

export function backdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom
}
