import { useEffect, useRef, useState } from 'react'
import type { PersonalItem, PersonalRef } from '@aria/contracts'
import { draftSearch } from '@aria/contracts/retrieval'

export function useSuggestions(items: PersonalItem[], text: string, excluded: string) {
  const worker = useRef<Worker | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [result, setResult] = useState<{
    items: PersonalItem[]
    text: string
    excluded: string
    hits: PersonalItem[]
  }>()
  useEffect(() => {
    if (unavailable || items.length < 100 || typeof Worker === 'undefined') return
    try {
      const w = new Worker(new URL('./suggestions.worker.ts', import.meta.url), { type: 'module' })
      worker.current = w
      // A WebView may reject the worker script before a draft even exists.
      w.onerror = w.onmessageerror = () => setUnavailable(true)
      w.postMessage({
        items: items.map(({ text, id, version, kind, done, updated, tags }) => ({
          text,
          id,
          version,
          kind,
          done,
          updated,
          tags,
        })),
      })
      return () => {
        w.terminate()
        worker.current = null
      }
    } catch {
      worker.current?.terminate()
      worker.current = null
      setUnavailable(true)
    }
  }, [items, unavailable])
  useEffect(() => {
    if (text.trim().length < 4) return
    const exclude = excluded ? excluded.split(',') : []
    const w = worker.current
    if (unavailable || !w) {
      const controller = new AbortController()
      const update = (hits: PersonalItem[]) => {
        if (!controller.signal.aborted) setResult({ items, text, excluded, hits })
      }
      void draftSearch.search(items, text, { exclude, signal: controller.signal }).then(update, () => update([]))
      return () => controller.abort()
    }
    const request = crypto.randomUUID()
    w.onmessage = ({ data }) => {
      if (data.request !== request) return
      if (data.failed) return setUnavailable(true)
      const hits = (data.refs as PersonalRef[]).flatMap(
        ({ id, version }) => items.find((i) => i.id === id && i.version === version) ?? [],
      )
      setResult({ items, text, excluded, hits })
    }
    w.postMessage({ text, exclude, request })
    return () => {
      w.onmessage = null
    }
  }, [items, text, excluded, unavailable])
  return result?.items === items && result.text === text && result.excluded === excluded ? result.hits : []
}
