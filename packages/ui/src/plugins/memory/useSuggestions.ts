import { useEffect, useRef, useState } from 'react'
import type { PersonalItem } from '@aria/contracts'
import { relatedPersonal } from '@aria/contracts/personal'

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
      w.postMessage({ items: items.map(({ text, id, kind, done, updated }) => ({ text, id, kind, done, updated })) })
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
      setResult({ items, text, excluded, hits: relatedPersonal(items, text, { exclude }).map((h) => h.item) })
      return
    }
    const request = crypto.randomUUID()
    w.onmessage = ({ data }) => {
      if (data.request !== request) return
      const hits = (data.ids as string[]).flatMap((id) => items.find((i) => i.id === id) ?? [])
      setResult({ items, text, excluded, hits })
    }
    w.postMessage({ text, exclude, request })
    return () => {
      w.onmessage = null
    }
  }, [items, text, excluded, unavailable])
  return result?.items === items && result.text === text && result.excluded === excluded ? result.hits : []
}
