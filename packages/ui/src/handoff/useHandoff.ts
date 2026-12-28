import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  HandoffEnd,
  HandoffPreview,
  HandoffProposal,
  HandoffStart,
  HandoffStatus,
  ModelChoice,
} from '@aria/contracts'
import { api, ApiError, message } from '../api'
import { useSegments } from './segments'
import { agentFromUrl, continueConversation, fromUrl } from '../chat/source'

const changed = () => {
  window.dispatchEvent(new Event('codex-changed'))
  window.dispatchEvent(new Event('handoff-changed'))
}
export function useHandoff(
  engine: HandoffEnd['engine'],
  id: string,
  open: (end: HandoffEnd, inline?: boolean) => void,
  history?: HandoffStatus[],
  snapshot?: HandoffStatus[],
  onRetarget?: () => void,
) {
  const [draft, setDraft] = useState<{ proposal: HandoffProposal; preview?: HandoffPreview }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)
  const [result, setResult] = useState<HandoffStatus>()
  const generation = useRef(0)
  const submitting = useRef<HandoffStart | undefined>(undefined)
  const active = useRef(false)
  const current = () => !!id && (engine === 'codex' ? agentFromUrl() : fromUrl()) === id
  const { links, incoming, status, departed } = useMemo(() => {
    const here = (end?: HandoffEnd) => end?.engine === engine && end.conversationId === id
    // A single conversation can receive a handoff and later start another one.
    const rows = new Map<string, HandoffStatus>()
    for (const s of [...(result ? [result] : []), ...(snapshot ?? []), ...(history ?? [])]) {
      if (!here(s.from) && !here(s.to)) continue
      const prev = rows.get(s.handoffId)
      if (!prev || prev.updatedAt < s.updatedAt || (prev.updatedAt === s.updatedAt && !s.awaitingMessage))
        rows.set(s.handoffId, s)
    }
    const links = [...rows.values()].sort((a, b) => b.createdAt - a.createdAt)
    const source = links.filter((s) => here(s.from))
    return {
      links,
      incoming: links.find((s) => here(s.to)),
      status: source[0],
      departed: source.some((s) => s.status === 'departed'),
    }
  }, [engine, id, history, snapshot, result])
  const timeline = useSegments(incoming)
  useLayoutEffect(() => {
    const root = timeline.segments[0]?.link.from
    if (root && current()) continueConversation({ engine, conversationId: id }, root)
  }, [timeline.segments, engine, id])
  // Also follows a queued handoff after polling, or an old bookmark on reload.
  useLayoutEffect(() => {
    if (status?.inline && status.status === 'departed' && !status.targetRemoved && status.to && current() && !draft)
      open(status.to, true)
  }, [status?.handoffId, status?.status, status?.targetRemoved, draft])
  const pending = status?.status === 'pending' || status?.status === 'departing'
  const uncertain = incoming?.delivery === 'unknown' || incoming?.delivery === 'bound'
  const frozen = departed || pending || uncertain
  const pickerLocked =
    uncertain ||
    pending ||
    links.some(
      (s) => s.status === 'departed' && !s.targetRemoved && s.from?.engine === engine && s.from.conversationId === id,
    )
  useLayoutEffect(() => {
    setResult(undefined)
    setDraft(undefined)
    setBusy(false)
    setError('')
    active.current = false
    submitting.current = undefined
    return () => {
      generation.current++
    }
  }, [id, engine])
  const checking = pending ? status : incoming?.delivery === 'bound' ? incoming : undefined
  useEffect(() => {
    if (!checking) return
    let live = true
    let timer: number
    async function poll(link: HandoffStatus) {
      try {
        const next = await api<HandoffStatus>('handoff/status?id=' + link.handoffId)
        if (!live) return
        if (next.status !== link.status || next.code !== link.code || next.delivery !== link.delivery) {
          setResult(next)
          changed()
          return
        }
      } catch {}
      if (live) timer = window.setTimeout(() => void poll(link), 1000)
    }
    timer = window.setTimeout(() => void poll(checking), 1000)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [checking?.handoffId, checking?.status, checking?.code, checking?.delivery])
  function close() {
    if (active.current) return
    generation.current++
    setBusy(false)
    setDraft(undefined)
    setError('')
  }
  async function preview(to: ModelChoice, omit: string[] = []) {
    const token = ++generation.current
    const proposal: HandoffProposal = {
      from: { engine, conversationId: id },
      to,
      strategy: 'summary',
      ...(incoming?.awaitingMessage ? { retarget: incoming.handoffId } : { omit, inline: true }),
    }
    setDraft((old) => (old ? { ...old, proposal } : { proposal }))
    setBusy(true)
    setError('')
    setRetry(false)
    submitting.current = undefined
    try {
      const next = await api<HandoffPreview>('handoff/preview', proposal)
      if (token === generation.current && current()) setDraft({ proposal, preview: next })
    } catch (e) {
      if (token === generation.current) {
        setDraft({ proposal })
        setError(message(e))
      }
    } finally {
      if (token === generation.current) setBusy(false)
    }
  }
  async function start(input: HandoffStart, token: number) {
    const next = await api<HandoffStatus>('handoff/start', input)
    changed()
    if (token !== generation.current) return
    setResult(next)
    setDraft(undefined)
    if (next.status === 'departed' && !next.targetRemoved && next.to && current()) {
      if (input.retarget) {
        if (next.to.engine !== engine || next.to.conversationId !== id) {
          // A retired gateway can hand its unsent summary to a direct model.
          // The empty target was replaced. Keep the existing draft and anchor.
          if (!next.inline) continueConversation(next.to, next.to)
          open(next.to, true)
        } else onRetarget?.()
      } else if (!next.inline) open(next.to)
    }
  }
  // A double-click accepts the chosen recipient for the already approved
  // summary. Never use this shortcut to generate or transfer new history.
  async function retarget(to: ModelChoice) {
    if (busy || active.current || frozen || !incoming?.awaitingMessage || !current()) return
    const token = ++generation.current
    const proposal: HandoffProposal = {
      from: { engine, conversationId: id },
      to,
      strategy: 'summary',
      retarget: incoming.handoffId,
    }
    active.current = true
    setBusy(true)
    setError('')
    try {
      const { revision } = await api<HandoffPreview>('handoff/preview', proposal)
      if (token !== generation.current || !current()) return
      await start({ ...proposal, revision, actionId: crypto.randomUUID(), confirm: true }, token)
    } finally {
      if (token === generation.current) {
        active.current = false
        setBusy(false)
      }
    }
  }
  async function confirm() {
    if (busy || active.current || !draft?.preview || !current()) return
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
      await start(input, token)
    } catch (e) {
      if (token !== generation.current) return
      const retryable = !(e instanceof ApiError) || e.code === 'LOCAL_CORE_UNAVAILABLE' || e.code === 'REQUEST_ERROR'
      setRetry(retryable)
      if (!retryable) {
        submitting.current = undefined
        setDraft({ proposal: draft.proposal })
      }
      setError(e instanceof ApiError && e.code === 'STALE_REVISION' ? '来源或接收方已变化，请重新预览。' : message(e))
    } finally {
      if (token === generation.current) {
        active.current = false
        setBusy(false)
      }
    }
  }
  async function check(link: HandoffStatus, action: 'cancel' | 'from' | 'to') {
    if (busy || !current()) return
    const token = ++generation.current
    setBusy(true)
    setError('')
    try {
      const next =
        action === 'cancel'
          ? await api<HandoffStatus>('handoff/cancel', { handoffId: link.handoffId })
          : await api<HandoffStatus>('handoff/status?id=' + link.handoffId)
      changed()
      if (token !== generation.current || !current()) return
      setResult(next)
      if (action === 'cancel') return
      const end = next[action]
      const own = action === 'from' ? next.to : next.from
      if (
        next.handoffId === link.handoffId &&
        own?.engine === engine &&
        own.conversationId === id &&
        !next.targetRemoved &&
        next.status === 'departed' &&
        end &&
        end.engine === link[action]?.engine &&
        end.conversationId === link[action]?.conversationId
      )
        open(end)
      else setError('关联对话已删除或不可用。')
    } catch (e) {
      if (token === generation.current) setError(message(e))
    } finally {
      if (token === generation.current) setBusy(false)
    }
  }
  return {
    draft,
    preview,
    retarget,
    busy,
    error,
    retry,
    confirm,
    check,
    close,
    status,
    incoming,
    links,
    timeline,
    departed,
    frozen,
    pickerLocked,
    submitting: active.current,
  }
}
export type Transfer = ReturnType<typeof useHandoff>
