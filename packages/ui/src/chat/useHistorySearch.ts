import { useEffect, useRef, useState } from 'react'
import type { ConversationItem, CodexSummary, HandoffEnd } from '@aria/contracts'
import { api, ApiError, message } from '../api'
import { previous, walkHistory } from '../handoff/segments'
import { literal, rows, type Transcript } from './message-text'

type Item = ConversationItem | CodexSummary
type Hit = { item: Item; before: string; match: string; after: string; count: number }
const batch = 20
async function read({ engine, conversationId: id }: HandoffEnd) {
  return engine === 'codex'
    ? api<Transcript>('agent/transcript', { id })
    : api<Transcript>('conversations/' + encodeURIComponent(id))
}
function sessionEnded(error: unknown) {
  return (
    error instanceof ApiError &&
    ['WORKSPACE_CHANGED', 'WORKSPACE_EXPIRED', 'FORBIDDEN', 'UNAUTHORIZED'].includes(error.code)
  )
}
async function scan(item: Item, pattern: RegExp, cancelled: () => boolean) {
  const end: HandoffEnd =
    'id' in item
      ? { engine: 'codex', conversationId: item.id }
      : { engine: 'direct', conversationId: item.conversationId }
  const current = await read(end)
  const link = previous(current.handoffs, end)
  let partial = false
  const history = link
    ? await walkHistory(link, cancelled, read).catch((error) => {
        if (sessionEnded(error)) throw error
        partial = true
        return []
      })
    : []
  let hit: Hit | undefined
  for (const { view } of [...history, { view: current }]) {
    if ('entries' in view && view.truncated) partial = true
    for (const { text } of rows(view)) {
      const m = pattern.exec(text)
      if (!m) continue
      if (hit) {
        hit.count++
        continue
      }
      const end = m.index + m[0].length
      let start = Math.max(0, m.index - 18),
        stop = end + 36
      if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!)) start--
      if (stop < text.length && /[\uDC00-\uDFFF]/.test(text[stop]!)) stop++
      hit = {
        item,
        count: 1,
        before: (start ? '…' : '') + text.slice(start, m.index),
        match: m[0],
        after: text.slice(end, stop) + (text.length > stop ? '…' : ''),
      }
    }
  }
  return { hit, partial }
}
type Progress = {
  error?: string
  items: Item[]
  done: number
  partial: number
  failed: number
  hits: Hit[]
  busy: boolean
}
export function useHistorySearch() {
  const [state, set] = useState<Progress>()
  const version = useRef(0)
  function reset() {
    version.current++
    set(undefined)
  }
  useEffect(
    () => () => {
      version.current++
    },
    [],
  )
  async function run(query: string, items: Item[], resume = false) {
    const pattern = literal(query.trim())
    if (!pattern) return
    const token = ++version.current
    const cancelled = () => token !== version.current
    const progress: Progress =
      resume && state ? { ...state, busy: true } : { items, done: 0, failed: 0, partial: 0, hits: [], busy: true }
    const limit = Math.min(progress.done + batch, progress.items.length)
    set({ ...progress })
    while (!cancelled() && progress.done < limit) {
      const group = progress.items.slice(progress.done, Math.min(limit, progress.done + 2))
      const results = await Promise.allSettled(group.map((item) => scan(item, pattern, cancelled)))
      if (cancelled()) return
      for (const result of results) {
        progress.done++
        if (result.status === 'rejected') {
          if (sessionEnded(result.reason)) {
            set({ ...progress, hits: [], busy: false, error: message(result.reason) })
            return
          }
          progress.failed++
          continue
        }
        if (result.value.partial) progress.partial++
        if (result.value.hit) progress.hits = [...progress.hits, result.value.hit]
      }
      set({ ...progress })
    }
    if (!cancelled()) set({ ...progress, busy: false })
  }
  return { state, run, reset }
}
