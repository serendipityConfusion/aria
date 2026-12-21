import { useEffect, useRef, useState } from 'react'
import type { HandoffPreview, HandoffProposal, HandoffStart, HandoffStatus, ModelChoice } from '@aria/contracts'
import { api, ApiError, message } from '../api'
import { agentFromUrl } from '../chat/source'

export function useHandoff(id: string, openDirect: (id: string) => void, history?: HandoffStatus[]) {
  const [draft, setDraft] = useState<{ proposal: HandoffProposal; preview?: HandoffPreview }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)
  const [result, setResult] = useState<HandoffStatus>()
  const generation = useRef(0)
  const submitting = useRef<HandoffStart | undefined>(undefined)
  const active = useRef(false)
  const status = [...(history ?? []), ...(result ? [result] : [])].sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const changed = () => window.dispatchEvent(new Event('codex-changed'))
  useEffect(
    () => () => {
      generation.current++
    },
    [id],
  )
  useEffect(() => {
    if (status?.status !== 'pending' && status?.status !== 'departing') return
    let live = true
    const timer = setInterval(() => {
      void api<HandoffStatus>('handoff/status?id=' + status.handoffId)
        .then((next) => {
          if (!live || next.status === status.status) return
          setResult(next)
          changed()
        })
        .catch(() => {})
    }, 1000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [status?.handoffId, status?.status])
  function close() {
    if (active.current) return
    generation.current++
    setBusy(false)
    setDraft(undefined)
    setError('')
  }
  async function preview(to: ModelChoice, omit: string[] = []) {
    const token = ++generation.current
    const proposal: HandoffProposal = { from: { engine: 'codex', conversationId: id }, to, strategy: 'summary', omit }
    setDraft((old) => (old ? { ...old, proposal } : { proposal }))
    setBusy(true)
    setError('')
    setRetry(false)
    submitting.current = undefined
    try {
      const next = await api<HandoffPreview>('handoff/preview', proposal)
      if (token === generation.current && agentFromUrl() === id) setDraft({ proposal, preview: next })
    } catch (e) {
      if (token === generation.current) setError(message(e))
    } finally {
      if (token === generation.current) setBusy(false)
    }
  }
  async function confirm() {
    if (busy || active.current || !draft?.preview || agentFromUrl() !== id) return
    active.current = true
    const token = generation.current
    const input = (submitting.current ??= {
      ...draft.proposal,
      revision: draft.preview.revision,
      actionId: crypto.randomUUID(),
      confirm: true,
    })
    setBusy(true)
    setError('')
    try {
      const next = await api<HandoffStatus>('handoff/start', input)
      changed()
      if (token !== generation.current) return
      setResult(next)
      setDraft(undefined)
      if (next.status === 'departed' && next.to && agentFromUrl() === id) openDirect(next.to.conversationId)
    } catch (e) {
      if (token === generation.current)
        setRetry(!(e instanceof ApiError) || e.code === 'LOCAL_CORE_UNAVAILABLE' || e.code === 'REQUEST_ERROR')
      if (token === generation.current)
        setError(e instanceof ApiError && e.code === 'STALE_REVISION' ? '来源或接收方已变化，请重新预览。' : message(e))
    } finally {
      active.current = false
      if (token === generation.current) setBusy(false)
    }
  }
  async function cancel() {
    if (!status || busy) return
    setBusy(true)
    try {
      setResult(await api('handoff/cancel', { handoffId: status.handoffId }))
      changed()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  return { draft, preview, busy, error, retry, confirm, cancel, close, status, submitting: active.current }
}
