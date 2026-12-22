import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  PersonalChange,
  PersonalDraft,
  PersonalItem,
  PersonalKind,
  PersonalSource,
  MemoryPolicy,
  PluginPanel,
  RuntimeSettings,
} from '@aria/contracts'
import { memoryPluginId, withinPersonalBudget } from '@aria/contracts/personal'
import { api, ApiError, message } from '../../api'

export const ref = ({ id, version }: PersonalItem) => ({ id, version })
export type Editor = { item?: PersonalItem; source?: PersonalSource; draft: PersonalDraft }
export function useMemoryPlugin(
  local: boolean,
  panel: PluginPanel | undefined,
  settings: RuntimeSettings | undefined,
  conversation: string,
  suspendAutomatic = false,
) {
  const enabled =
    local &&
    !!(panel ? panel.plugins.find((p) => p.id === memoryPluginId)?.enabled : settings?.plugins.includes(memoryPluginId))
  const [items, setItems] = useState<PersonalItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failure, setFailure] = useState('')
  const [policy, setPolicy] = useState<MemoryPolicy>({ enabled: false, version: null })
  const [userPaused, setPaused] = useState(false)
  const paused = userPaused || suspendAutomatic
  const [learned, setLearned] = useState<PersonalItem>()
  const stamp = useRef('')
  const known = useRef<Set<string> | undefined>(undefined)
  const accept = useCallback((list: PersonalItem[]) => {
    if (known.current) {
      const fresh = list.find((i) => i.automatic && !known.current!.has(i.id))
      setLearned((prev) => fresh ?? (prev && list.find((i) => i.version === prev.version)))
    }
    known.current = new Set(list.map((i) => i.id))
    setItems(list)
  }, [])
  const [saved, setSaved] = useState(0)
  useEffect(() => {
    if (!saved) return
    const timer = window.setTimeout(() => setSaved(0), 2200)
    return () => window.clearTimeout(timer)
  }, [saved])
  const [editor, setEditor] = useState<Editor>()
  const [preview, setPreview] = useState(false)
  const [once, setOnce] = useState<string[]>([])
  const [mutedByChat, setMuted] = useState<Record<string, string[]>>({})
  const muted = mutedByChat[conversation] ?? []
  const [excluded, setExcluded] = useState<string[]>([])
  const [filter, setFilter] = useState<PersonalKind | 'all'>('all')
  const sequence = useRef(0)
  const load = useCallback(
    async (next?: MemoryPolicy) => {
      if (!enabled) return
      const current = ++sequence.current
      try {
        const data = await api<{
          items: PersonalItem[]
          policy: MemoryPolicy
          stamp: string
          muted?: Record<string, string[]>
        }>(next ? 'personal/automatic' : 'personal/state', next)
        if (current === sequence.current) {
          stamp.current = data.stamp
          setPolicy(data.policy)
          setMuted(data.muted ?? {})
          accept(data.items)
          setLoaded(true)
          setFailure('')
        }
      } catch (e) {
        if (current === sequence.current) {
          setFailure(message(e))
          setItems([])
          setLoaded(false)
        }
        if (next) throw e
      }
    },
    [enabled, accept],
  )
  const refresh = useCallback(() => load(), [load])
  async function configure(enabled: boolean) {
    try {
      await load({ enabled, version: policy.version })
      setPaused(false)
      if (!enabled) setLearned(undefined)
    } catch (e) {
      await refresh()
      throw e
    }
  }
  useEffect(() => {
    if (enabled) void refresh()
    else {
      stamp.current = ''
      known.current = undefined
      setItems([])
      setMuted({})
      setLoaded(false)
      setFailure('')
      setSaved(0)
      setPolicy({ enabled: false, version: null })
      setLearned(undefined)
      setEditor(undefined)
      setOnce([])
      setExcluded([])
      setPaused(false)
      setPreview(false)
      setFilter('all')
    }
    return () => {
      sequence.current++
    }
  }, [enabled, refresh])
  useEffect(() => {
    if (!enabled) return
    let live = true
    let pending = false
    const sync = async () => {
      if (pending) return
      pending = true
      try {
        const state = await api<{ stamp: string }>('personal/stamp')
        if (live && state.stamp !== stamp.current) await refresh()
      } catch {
      } finally {
        pending = false
      }
    }
    // Only fetch the list if the local version changed. No model calls.
    const timer = policy.enabled ? window.setInterval(sync, 1800) : undefined
    window.addEventListener('focus', sync)
    return () => {
      live = false
      window.clearInterval(timer)
      window.removeEventListener('focus', sync)
    }
  }, [enabled, policy.enabled, refresh])
  const reset = useCallback(() => {
    setPaused(false)
    setOnce([])
    setExcluded([])
    setPreview(false)
  }, [])
  const selected = !enabled
    ? []
    : items.filter((i) => (i.pinned || once.includes(i.version)) && !excluded.includes(i.id) && !muted.includes(i.id))
  const remaining = !enabled ? [] : items.filter((i) => i.kind === 'todo' && !i.done)
  async function change(body: PersonalChange) {
    if (body.action === 'save' && body.entry.pinned) {
      const other = selected.filter((i) => !('id' in body) || i.id !== body.id)
      if (!withinPersonalBudget([...other, body.entry])) throw new ApiError('PERSONAL_LIMIT')
    }
    const current = ++sequence.current
    try {
      const result = await api<PersonalItem[]>('personal', body)
      if (current !== sequence.current) return
      setFailure('')
      setLoaded(true)
      accept(result)
      if (body.action === 'save') setSaved(Date.now())
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PERSONAL_CHANGED') void refresh()
      throw e
    }
  }
  function capture(text: string, source: PersonalSource) {
    setEditor({
      draft: { kind: 'memory', text, pinned: false },
      source: { ...source, title: source.title.slice(0, 160) },
    })
  }
  async function mute(id: string, value: boolean) {
    const ids = await api<string[]>('personal/mute', { conversation, id, muted: value })
    setMuted((prev) => ({ ...prev, [conversation]: ids }))
  }
  function attach(item: PersonalItem) {
    if (muted.includes(item.id)) throw new ApiError('PERSONAL_MUTED')
    if (!selected.includes(item) && !withinPersonalBudget([...selected, item])) throw new ApiError('PERSONAL_LIMIT')
    if (!item.pinned) setOnce([...once, item.version])
    setExcluded(excluded.filter((id) => id !== item.id))
  }
  function skip(item: PersonalItem) {
    setExcluded((current) => [...current, item.id])
    if (selected.length === 1) setPreview(false)
  }
  return {
    enabled,
    saved,
    policy,
    configure,
    paused,
    suspendAutomatic,
    setPaused,
    learned,
    setLearned,
    items,
    loaded,
    failure,
    refresh,
    filter,
    setFilter,
    editor,
    setEditor,
    preview,
    setPreview,
    selected,
    muted,
    mute,
    excluded: [...excluded, ...muted],
    remaining,
    change,
    reset,
    attach,
    skip,
    capture,
    references:
      enabled && loaded && policy.enabled && policy.version && !paused
        ? { personal: { automatic: policy.version, items: selected.map(ref) } }
        : selected.length
          ? { personal: selected.map(ref) }
          : {},
    changed: (error: unknown) => {
      if (error instanceof ApiError && error.code === 'PERSONAL_CHANGED') void refresh()
    },
  }
}
export type Personal = ReturnType<typeof useMemoryPlugin>
