import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CodexSummary, ConversationItem } from '@aria/contracts'
import { assistant, localCore, remote } from '../api'
import { previous } from '../handoff/segments'

type Row = CodexSummary | ConversationItem
function historyKey(row: Row) {
  return 'id' in row ? 'codex:' + row.id : 'direct:' + row.conversationId
}
function read(key: string) {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(value)) return new Set<string>(value.filter((id) => typeof id === 'string'))
  } catch {}
  return new Set<string>()
}

export function useHistoryFavorites(items: ConversationItem[], agents: CodexSummary[]) {
  const key =
    'aria.history.favorites.' +
    JSON.stringify([localCore ? 'mac' : 'web', remote?.origin, remote?.id, remote?.username, assistant])
  const [saved, setSaved] = useState(() => read(key))
  const fallback = useRef<Set<string> | undefined>(undefined)
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) {
        if (!fallback.current) setSaved(read(key))
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])
  const update = useCallback(
    (id: string, on: boolean) => {
      const next = fallback.current ? new Set(fallback.current) : read(key)
      if (on) next.add(id)
      else if (!next.delete(id)) return
      try {
        if (next.size) localStorage.setItem(key, JSON.stringify([...next]))
        else localStorage.removeItem(key)
        fallback.current = undefined
      } catch {
        fallback.current = next
      }
      setSaved(next)
    },
    [key],
  )
  // The visible end of an inline handoff can change. Keep the star on the original conversation.
  const roots = useMemo(() => {
    const parents = new Map<string, string>()
    for (const row of [...items, ...agents]) {
      const end =
        'id' in row
          ? { engine: 'codex' as const, conversationId: row.id }
          : { engine: 'direct' as const, conversationId: row.conversationId }
      const from = previous(row.handoffs, end)?.from
      if (from) parents.set(historyKey(row), from.engine + ':' + from.conversationId)
    }
    const roots = new Map<string, string>()
    for (const key of parents.keys()) {
      let id = key
      const seen = new Set<string>()
      while (parents.has(id) && !seen.has(id)) {
        seen.add(id)
        id = parents.get(id)!
      }
      roots.set(key, id)
    }
    return roots
  }, [items, agents])
  function root(row: Row) {
    const id = historyKey(row)
    return roots.get(id) ?? id
  }
  const remove = useCallback((id: string) => update(id, false), [update])
  return {
    temporary: !!fallback.current,
    has: (row: Row) => saved.has(root(row)),
    toggle: (row: Row) => {
      const id = root(row)
      update(id, !saved.has(id))
    },
    remove,
  }
}
