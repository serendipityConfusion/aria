import { useLayoutEffect, useRef, useState } from 'react'
const pageSize = 12000
const jumps = new WeakMap<Element, (offset: number) => void>()
export function revealOffset(node: Element, offset: number) {
  jumps.get(node)?.(offset)
}
// Keep surrogate pairs intact even at page boundaries.
function edge(text: string, n: number) {
  return n > 0 && n < text.length && /[\uDC00-\uDFFF]/.test(text[n]!) ? n - 1 : n
}
export function Output({ text, live = false }: { text: string; live?: boolean }) {
  const [index, select] = useState(0)
  const pagesRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = pagesRef.current
    if (!node) return
    function jump(offset: number) {
      const page = Math.floor(offset / pageSize)
      select(offset >= edge(text, (page + 1) * pageSize) ? page + 1 : page)
    }
    jumps.set(node, jump)
    return () => {
      jumps.delete(node)
    }
  }, [text, live])
  const tail = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    const node = tail.current
    if (!live || !node) return
    const follow = () => {
      node.scrollTop = node.scrollHeight
    }
    follow()
    const resize = new ResizeObserver(follow)
    resize.observe(node)
    resize.observe(node.firstElementChild!)
    return () => resize.disconnect()
  }, [live, text])
  if (text.length <= pageSize) return <pre>{text}</pre>
  if (live)
    return (
      <>
        <small>实时预览 · 仅显示末尾</small>
        <pre ref={tail}>
          <span style={{ display: 'block' }}>{text.slice(edge(text, text.length - pageSize))}</span>
        </pre>
      </>
    )
  const pages = Math.ceil(text.length / pageSize)
  const current = Math.min(index, pages - 1)
  return (
    <div ref={pagesRef} className="paged-output">
      <div role="group" aria-label="输出分页">
        <button disabled={!current} onClick={() => select(current - 1)}>
          上一页
        </button>
        <span role="status">
          第 {current + 1} / {pages} 页
        </span>
        <button disabled={current === pages - 1} onClick={() => select(current + 1)}>
          下一页
        </button>
        <button disabled={current === pages - 1} onClick={() => select(pages - 1)}>
          末页
        </button>
      </div>
      <pre key={current}>{text.slice(edge(text, current * pageSize), edge(text, (current + 1) * pageSize))}</pre>
    </div>
  )
}
