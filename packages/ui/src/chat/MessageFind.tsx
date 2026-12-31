import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { ChevronUp, ChevronDown, Search, X } from 'lucide-react'
import type { ChatSnapshot, CodexSnapshot } from '@aria/contracts'
import type { Transfer } from '../handoff/useHandoff'
import { rows, literal } from './message-text'
import { composing } from '../dialog'
import { revealOffset } from './Output'
import { revealRow } from './HistoryRow'
import './message-find.css'

type View = ChatSnapshot | CodexSnapshot
function locate(root: HTMLElement, id: string, offset: number, pattern: RegExp) {
  const selector = '[data-find="' + CSS.escape(id) + '"]'
  const slot = root.querySelector('.history-slot' + selector)
  if (slot) flushSync(() => revealRow(slot))
  const node = root.querySelector<HTMLElement>(selector)
  if (!node) return
  const output = node.querySelector('.paged-output')
  if (output) flushSync(() => revealOffset(output, offset))
  node.classList.add('found-message')
  const body = node.querySelector('.paged-output pre,.markdown,p,pre') ?? node
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  let range: Range | undefined
  for (let part = walker.nextNode(); part; part = walker.nextNode()) {
    const match = pattern.exec(part.nodeValue ?? '')
    if (!match) continue
    range = document.createRange()
    range.setStart(part, match.index)
    range.setEnd(part, match.index + match[0].length)
    break
  }
  function center() {
    if (!node?.isConnected) return
    node.scrollIntoView({ block: 'center' })
    if (range) {
      for (const scroller of [output?.querySelector('pre'), root.querySelector('.dialog')]) {
        if (!scroller || scroller.scrollHeight <= scroller.clientHeight) continue
        const rect = range.getBoundingClientRect()
        scroller.scrollTop +=
          rect.top - scroller.getBoundingClientRect().top + (rect.height - scroller.clientHeight) / 2
      }
    }
  }
  if (range && CSS.highlights) CSS.highlights.set('aria-match', new Highlight(range))
  center()
  // Nearby placeholders change height as they mount. Keep the target stable
  // through that layout, yielding immediately to manual navigation.
  const article = node.closest('article')
  const layout = new ResizeObserver(center)
  if (slot && article) layout.observe(article)
  const stop = () => layout.disconnect()
  const timer = window.setTimeout(stop, 500)
  root.addEventListener('wheel', stop, { passive: true })
  root.addEventListener('touchstart', stop, { passive: true })
  return () => {
    clearTimeout(timer)
    stop()
    root.removeEventListener('wheel', stop)
    root.removeEventListener('touchstart', stop)
    node.classList.remove('found-message')
    CSS.highlights?.delete('aria-match')
  }
}

export type PendingFind = { query: string; consume: () => void }
export function useMessageFind(
  id: string,
  chat: RefObject<HTMLDivElement | null>,
  view: View | undefined,
  transfer: Transfer,
  active: boolean,
  setActive: (value: boolean) => void,
  pending: PendingFind | undefined,
) {
  const [opened, setOpen] = useState('')
  const [seed, setSeed] = useState({ query: '', version: 0 })
  const field = useRef<HTMLInputElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  const open = !!id && opened === id && !!view && !active
  function start() {
    if (open) {
      field.current?.select()
      return
    }
    const focus = document.activeElement
    previous.current = focus instanceof HTMLElement && !focus.closest('dialog') ? focus : null
    setSeed({ query: '', version: 0 })
    setActive(false)
    setOpen(id)
  }
  useEffect(() => {
    if (!pending || !view || active || transfer.timeline.loading) return
    previous.current = null
    setSeed((s) => ({ query: pending.query, version: s.version + 1 }))
    setOpen(id)
    pending.consume()
  }, [pending, view, active, id, transfer.timeline.loading])
  function close() {
    setOpen('')
    setSeed({ query: '', version: 0 })
    const target = previous.current
    if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
    else
      chat.current
        ?.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送消息"]')
        ?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!open) {
      setOpen('')
      previous.current = null
    }
  }, [open, id])
  useEffect(() => {
    if (!view || !id || active || !chat.current) return
    function shortcut(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.altKey ||
        e.shiftKey ||
        !(e.metaKey || e.ctrlKey) ||
        e.key.toLowerCase() !== 'f' ||
        composing(e) ||
        document.querySelector('dialog:modal') ||
        !chat.current?.querySelector('.dialog')?.getClientRects().length
      )
        return
      e.preventDefault()
      start()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })
  return {
    findButton:
      view && id ? (
        <button onClick={start}>
          <Search />
          查找对话内容
        </button>
      ) : null,
    findBar: open ? (
      <FindBar
        initial={seed.query}
        key={id + ':' + seed.version}
        view={view}
        transfer={transfer}
        field={field}
        chat={chat}
        close={close}
      />
    ) : null,
  }
}
function FindBar({
  initial,
  view,
  transfer,
  field,
  chat,
  close,
}: {
  initial: string
  view: View
  transfer: Transfer
  field: RefObject<HTMLInputElement | null>
  chat: RefObject<HTMLDivElement | null>
  close: () => void
}) {
  const [text, search] = useState(initial)
  const [index, move] = useState(0)
  const [repeat, jumpAgain] = useState(0)
  const query = text.trim()
  const pattern = useMemo(() => literal(query), [query])
  const { timeline, incoming } = transfer
  const include = !!incoming?.inline && !timeline.loading && !timeline.failed
  const matches = useMemo(() => {
    if (!pattern) return []
    const history = include ? timeline.segments.flatMap(({ id, view }) => rows(view, id + ':')) : []
    return [...history, ...rows(view)].flatMap(({ id, text }) => {
      const offset = text.search(pattern)
      return offset < 0 ? [] : [{ id, offset, text }]
    })
  }, [pattern, view, include, timeline.segments])
  const total = matches.length
  const current = Math.min(index, total - 1)
  const hit = matches[current]
  function step(by: number) {
    if (total === 1) jumpAgain((n) => n + 1)
    else if (total) move((current + by + total) % total)
  }
  useEffect(() => {
    field.current?.focus()
  }, [field])
  const id = hit?.id,
    offset = hit?.offset
  useEffect(() => {
    if (!id || offset === undefined || !pattern) return
    let clear: (() => void) | undefined
    const frame = requestAnimationFrame(() => {
      if (chat.current) clear = locate(chat.current, id, offset, pattern)
    })
    return () => {
      cancelAnimationFrame(frame)
      clear?.()
    }
  }, [id, offset, pattern, chat, repeat])
  return (
    <div
      className="message-find"
      role="search"
      aria-label="查找对话内容"
      onKeyDown={(e) => {
        if (composing(e.nativeEvent)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
        if (e.key === 'Enter' && e.target === field.current) {
          e.preventDefault()
          step(e.shiftKey ? -1 : 1)
        }
      }}
    >
      <input
        ref={field}
        aria-label="查找消息"
        type="text"
        autoComplete="off"
        spellCheck={false}
        placeholder="查找消息"
        maxLength={200}
        value={text}
        onChange={(e) => {
          search(e.target.value)
          move(0)
        }}
      />
      <span role="status">{query ? (hit ? current + 1 + ' / ' + total : '无匹配') : ''}</span>
      <button aria-label="上一条匹配" disabled={!total} onClick={() => step(-1)}>
        <ChevronUp />
      </button>
      <button aria-label="下一条匹配" disabled={!total} onClick={() => step(1)}>
        <ChevronDown />
      </button>
      <button aria-label="关闭查找" onClick={close}>
        <X />
      </button>
      {hit && (
        <small>
          {hit.text.slice(Math.max(0, hit.offset - 14), hit.offset)}
          <mark>{hit.text.slice(hit.offset, hit.offset + query.length)}</mark>
          {hit.text.slice(hit.offset + query.length, hit.offset + query.length + 28)}
        </small>
      )}
    </div>
  )
}
