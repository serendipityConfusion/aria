import { useEffect, useState } from 'react'
import type { ChatSnapshot, CodexSnapshot, HandoffEnd, HandoffStatus, ModelAttempt } from '@aria/contracts'
import { api, localCore, remote } from '../api'
import { displayAttempts } from '../local-model'

type Segment = {
  link: HandoffStatus
  id: string
  view: ChatSnapshot | CodexSnapshot
  requests: ModelAttempt[]
}

const matches = (a: HandoffEnd | undefined, b: HandoffEnd) =>
  a?.engine === b.engine && a.conversationId === b.conversationId

export function previous(links: HandoffStatus[] | undefined, end: HandoffEnd) {
  return links?.find((s) => s.inline && s.status === 'departed' && !s.targetRemoved && s.from && matches(s.to, end))
}

// Follow only reciprocal links from this assistant. Old engine sessions are
// read-only and never become part of the active snapshot or model request.
export async function walkHistory<T extends { handoffs?: HandoffStatus[] }>(
  incoming: HandoffStatus,
  cancelled: () => boolean,
  read: (end: HandoffEnd) => Promise<T>,
) {
  const segments: { link: HandoffStatus; id: string; view: T }[] = []
  const seen = new Set([incoming.to?.conversationId])
  let link: HandoffStatus | undefined = incoming
  while (link?.inline && link.from && link.to && !cancelled()) {
    const end: HandoffEnd = link.from
    const id = end.conversationId
    if (seen.has(id) || !localCore || remote || !/^[a-f0-9-]{36}$/.test(id)) throw Error('INVALID_MESSAGE')
    seen.add(id)
    const view = await read(end)
    const current = link
    if (
      !view.handoffs?.some(
        (s) =>
          s.handoffId === current.handoffId &&
          s.inline &&
          s.status === 'departed' &&
          !s.targetRemoved &&
          matches(s.from, end) &&
          matches(s.to, current.to!),
      )
    )
      throw Error('STALE_REVISION')
    segments.push({ link, id, view })
    link = previous(view.handoffs, end)
  }
  return segments.reverse()
}

export async function readSegments(incoming: HandoffStatus, cancelled = () => false, withRequests = true) {
  const segments: Segment[] = []
  const names = new Map<string, string>()
  const history = await walkHistory(incoming, cancelled, async (end) => {
    const id = end.conversationId
    const url = 'conversations/' + id
    const view = end.engine === 'codex' ? await api<CodexSnapshot>('agent/poll', { id }) : await api<ChatSnapshot>(url)
    return view
  })
  for (const { link, id, view } of history) {
    const url = 'conversations/' + id
    const requests =
      withRequests && link.from?.engine === 'direct' && !cancelled()
        ? await api<ModelAttempt[]>(url + '/requests')
            .then((rows) => displayAttempts(rows, names))
            .catch(() => [])
        : []
    segments.push({ link, id, view, requests })
  }
  return segments
}

const empty: Segment[] = []
export function useSegments(incoming?: HandoffStatus) {
  const key = incoming?.inline && incoming.from && incoming.to ? incoming.handoffId : undefined
  const [result, setResult] = useState<{ key: string; segments: Segment[]; failed?: boolean }>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!key || !incoming) {
      setResult(undefined)
      return
    }
    let cancelled = false
    readSegments(incoming, () => cancelled).then(
      (segments) => {
        if (!cancelled) setResult({ key, segments })
      },
      () => {
        if (!cancelled) setResult({ key, segments: empty, failed: true })
      },
    )
    return () => {
      cancelled = true
    }
  }, [key, attempt])
  const loaded = result?.key === key ? result : undefined
  return {
    segments: loaded?.segments ?? empty,
    loading: !!key && !loaded,
    failed: loaded?.failed,
    retry: () => {
      setResult(undefined)
      retry((v) => v + 1)
    },
  }
}
