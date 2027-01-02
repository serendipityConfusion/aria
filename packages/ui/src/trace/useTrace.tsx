import { type PendingFind, useMessageFind } from '../chat/MessageFind'
import { flushSync } from 'react-dom'
import { revealRow } from '../chat/HistoryRow'
import { composing } from '../dialog'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { AuditItem, ChatSnapshot, CodexSnapshot, ModelAttempt } from '@aria/contracts'
import { evidence } from './evidence'
import { stepInfo } from '../Progress'
import { api, message } from '../api'
import type { Transfer } from '../handoff/useHandoff'
import { projectDirect, projectCodex } from './project'
import { RecordDetail } from './RecordDetail'
import { TraceView } from './TraceView'
import { ToolSummary } from './ToolSummary'
import type { TraceEvent } from './types'
import type { PendingItem } from './pending'
import './conversation.css'

type Source = {
  pendingFind: PendingFind | undefined
  id: string
  transfer: Transfer
  hasTabs: boolean
  pending: PendingItem[]
  active: boolean
  setActive: (value: boolean) => void
  error: string
} & (
  | { engine: 'direct'; snapshot: ChatSnapshot | undefined; requests: ModelAttempt[]; offline: boolean }
  | { engine: 'codex'; snapshot: CodexSnapshot | undefined; selectPending: (id: string) => void }
)

function destinationSelector(item: TraceEvent | PendingItem) {
  if (item.kind === 'pending') return '[data-pending="' + CSS.escape(item.id) + '"]'
  const message =
    item.message && !item.entry?.agent && (item.kind === 'user' || item.kind === 'answer')
      ? (item.message.seq ?? item.entry?.id)
      : undefined
  if (message !== undefined) {
    const key = (item.segment ? item.segment + ':' : '') + message
    return '[data-find="' + CSS.escape(key) + '"]'
  }
  return item.isTool ? '[data-event="' + CSS.escape(item.id) + '"]' : '[data-turn="' + CSS.escape(item.turn) + '"]'
}

function useAudit(ids: string[], active: boolean, last?: number) {
  const [loaded, setLoaded] = useState<{ ids: string[]; rows: Map<string, AuditItem[]>; error?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!ids.length || !active) return
    let disposed = false
    void Promise.allSettled(
      ids.map((id) => api<AuditItem[]>('conversations/' + encodeURIComponent(id) + '/audit')),
    ).then((results) => {
      if (disposed) return
      const rows = new Map<string, AuditItem[]>()
      let error = ''
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') rows.set(ids[index]!, result.value)
        else error = message(result.reason)
      })
      setLoaded({ ids, rows, error })
    })
    return () => {
      disposed = true
    }
  }, [ids, last, retry, active])
  const current = loaded?.ids === ids ? loaded : undefined
  const status = current?.error ? (
    <p role="alert">
      审计记录加载失败 · {current.error}
      <button
        onClick={() => {
          setLoaded(undefined)
          setRetry((n) => n + 1)
        }}
      >
        重新加载
      </button>
    </p>
  ) : ids.length && !current ? (
    <p role="status">正在加载审计记录…</p>
  ) : null
  return { rows: current?.rows, status }
}

function liveInterval(row: TraceEvent) {
  return (row.kind === 'network' && row.state === 'retrying') || (!!row.turnTiming && row.state === 'running')
}

export function useTrace(source: Source) {
  const { id, hasTabs, setActive, error, transfer, pending } = source
  const handoffs = transfer.links
  const active = hasTabs && source.active
  const direct = source.engine === 'direct' ? source.snapshot : undefined
  const codex = source.engine === 'codex' ? source.snapshot : undefined
  const requests = source.engine === 'direct' ? source.requests : undefined
  // Old snapshots may contain only an audit denial, without a matching tool.call.
  const last = direct?.events.findLast((e) => /^(tool|write|permission)\./.test(e.type))?.seq ?? direct?.lastEventSeq
  const segments = transfer.timeline.segments
  const liveIds = useMemo(() => (id && last !== undefined ? [id] : []), [id, last !== undefined])
  const earlierIds = useMemo(() => segments.flatMap(({ id, view }) => ('entries' in view ? [] : [id])), [segments])
  const audit = useAudit(liveIds, active, last)
  const earlierAudit = useAudit(earlierIds, active)
  const currentEvents = useMemo(
    () =>
      direct
        ? projectDirect({ ...direct, handoffs }, requests, audit.rows?.get(id), id)
        : codex
          ? projectCodex({ ...codex, handoffs })
          : [],
    [direct, requests, audit.rows, codex, id, handoffs],
  )
  const previousEvents = useMemo(
    () =>
      segments.flatMap(({ id: segment, view, requests }) => {
        const handoffs = view.handoffs?.filter((s) => s.to?.conversationId === segment) ?? []
        const rows =
          'entries' in view
            ? projectCodex({ ...view, handoffs })
            : projectDirect({ ...view, handoffs }, requests, earlierAudit.rows?.get(segment), segment)
        // Turn numbers, tool IDs and step IDs are scoped to their engine session.
        return rows.map((row) => ({
          ...row,
          segment,
          id: segment + ':' + row.id,
          turn: row.turn && segment + ':' + row.turn,
          ...(row.refs && { refs: row.refs.map((ref) => segment + ':' + ref) }),
        }))
      }),
    [segments, earlierAudit.rows],
  )
  const results = useMemo(() => {
    const snapshot = direct ?? codex
    return snapshot ? evidence(snapshot, currentEvents) : { items: [], answer: '' }
  }, [direct, codex, currentEvents])
  const liveTiming = active && currentEvents.some(liveInterval)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!liveTiming) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [liveTiming])
  const events = useMemo(
    () =>
      [...previousEvents, ...currentEvents].map((row) =>
        liveInterval(row) && row.start != null && !row.segment
          ? { ...row, duration: Math.max(0, now - row.start) }
          : row.kind === 'step' && row.events?.length && !row.isTool
            ? { ...row, title: stepInfo(row.events).title, subject: '' }
            : row,
      ),
    [previousEvents, currentEvents, now],
  )
  const displayedRequests = useMemo(() => {
    const bySegment = new Map<string, ModelAttempt[]>()
    for (const row of events) {
      if (!row.model) continue
      const key = row.segment ?? id
      const attempts = bySegment.get(key) ?? []
      attempts.push(row.model)
      bySegment.set(key, attempts)
    }
    return bySegment
  }, [events, id])
  const tools = useMemo(
    () =>
      Map.groupBy(
        events.filter((e) => e.isTool),
        (e) => e.turn,
      ),
    [events],
  )
  const turns = useMemo(() => {
    const names = new Map<string, string>()
    function codexTurns(view: CodexSnapshot, prefix = '') {
      const seen = new Set<string>()
      for (const e of view.entries)
        if (!e.agent && e.kind === 'user' && (!e.turnId || !seen.has(e.turnId))) {
          names.set(prefix + e.id, e.text)
          if (e.turnId) seen.add(e.turnId)
        }
    }
    for (const { id: segment, view } of segments) {
      if ('entries' in view) {
        codexTurns(view, segment + ':')
      } else for (const m of view.messages) if (m.role === 'user') names.set(segment + ':' + m.seq, m.content)
    }
    if (direct) for (const m of direct.messages) if (m.role === 'user') names.set(String(m.seq), m.content)
    if (codex) codexTurns(codex)
    return names
  }, [direct, codex, segments])

  const key = useId()
  const chat = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<{ conversation: string; id: string } | null>(null)
  const [visited, setVisited] = useState<string>()
  const find = useMessageFind(
    id,
    chat,
    hasTabs ? source.snapshot : undefined,
    transfer,
    active,
    setActive,
    source.pendingFind,
  )
  const target = useRef<{ conversation: string; item: TraceEvent | PendingItem } | null>(null)
  const [missing, setMissing] = useState('')
  useEffect(() => {
    setFocus(null)
    setMissing('')
    target.current = null
  }, [id])
  useEffect(() => {
    if (!active) return
    setVisited(id)
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || composing(e) || e.defaultPrevented || document.querySelector('dialog:modal')) return
      setActive(false)
      document.getElementById(key + '-chat')?.focus()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [id, active, key, setActive])
  function jump(item: TraceEvent | PendingItem) {
    if (source.engine === 'codex' && item.kind === 'pending') source.selectPending(item.id)
    if (item.kind !== 'pending' && item.turn) {
      const target = item.isTool ? '[data-turn="' + CSS.escape(item.turn) + '"]' : destinationSelector(item)
      const slot = chat.current?.querySelector('.history-slot' + target)
      if (slot) flushSync(() => revealRow(slot))
    }
    target.current = { conversation: id, item }
    setActive(false)
  }
  useLayoutEffect(() => {
    const destination = target.current
    if (active || !destination) return
    target.current = null
    if (destination.conversation !== id) return
    const { item } = destination
    const card = item.kind === 'pending'
    const selector = destinationSelector(item)
    const node = chat.current?.querySelector<HTMLElement>(selector)
    if (!node || node.closest('[hidden]')) {
      setMissing(card ? '这项待处理事项已更新，请查看最新对话。' : '原记录已不可用，无法定位。')
      document.getElementById(key + '-chat')?.focus()
      return
    }
    setMissing('')
    if (node instanceof HTMLDetailsElement) {
      const group = node.closest('details.tool-group')
      if (group instanceof HTMLDetailsElement) group.open = true
      const batch = node.closest('details.tool-batch')
      if (batch instanceof HTMLDetailsElement) batch.open = true
      node.open = true
      node.querySelector('summary')?.focus({ preventScroll: true })
    } else {
      node.tabIndex = -1
      node.focus({ preventScroll: true })
    }
    if (card) node.scrollTop = 0
    node.scrollIntoView({ block: card ? 'start' : 'center' })
  }, [active, id, key])

  function inspect(event: TraceEvent) {
    setFocus({ conversation: id, id: event.id })
    setActive(true)
  }
  function pendingButtons(event?: TraceEvent) {
    if (event?.segment) return null
    return pending.map((item, index) => {
      if (event && !item.records.includes(event.id)) return null
      return (
        <button
          key={item.id}
          className={event ? 'trace-pending-link' : 'trace-pending'}
          title={'定位到对话卡片 · ' + item.label}
          onClick={() => jump(item)}
        >
          <b>
            {event ? '定位到卡片' : '待处理'}
            {pending.length > 1 && ' ' + (index + 1) + '/' + pending.length}
          </b>
          <span>{item.label}</span>
          <ChevronRight aria-hidden="true" />
        </button>
      )
    })
  }
  const tabs = (
    <div
      role="tablist"
      aria-label="会话视图"
      className="conversation-tabs"
      onKeyDown={(e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        const next = e.key === 'Home' ? false : e.key === 'End' ? true : !active
        setActive(next)
        document.getElementById(key + (next ? '-trace' : '-chat'))?.focus()
      }}
    >
      <button
        role="tab"
        id={key + '-chat'}
        aria-selected={!active}
        aria-controls={key + '-messages'}
        tabIndex={active ? -1 : 0}
        onClick={() => setActive(false)}
      >
        对话
      </button>
      <button
        role="tab"
        id={key + '-trace'}
        aria-selected={active}
        aria-controls={key + '-records'}
        tabIndex={active ? 0 : -1}
        onClick={() => setActive(true)}
      >
        调用链路{pending.length > 0 && <span aria-label={pending.length + ' 项待处理'} />}
      </button>
    </div>
  )
  const panel = (
    <div
      id={key + '-records'}
      className="trace-panel"
      role="tabpanel"
      aria-labelledby={key + '-trace'}
      hidden={!active}
    >
      {pending.length > 0 && (
        <div className="trace-pending-list" role="group" aria-label="待处理事项">
          {pendingButtons()}
        </div>
      )}
      {source.engine === 'direct' && source.offline && <p role="status">正在重连，调用链路可能有延迟。</p>}
      {active && error && <p role="alert">{error}</p>}
      {codex?.truncated && <p role="status">仅保留最近记录，早期步骤可能缺失。</p>}
      {active && audit.status}
      {active && earlierAudit.status}
      {id && !source.snapshot
        ? !error && <p role="status">正在加载调用链路…</p>
        : (active || visited === id) && (
            <TraceView
              conversationId={id}
              key={id}
              active={active}
              events={events}
              turns={turns}
              focus={focus?.conversation === id ? focus : null}
              onReturn={jump}
              renderPending={pendingButtons}
              renderDetail={(record, tab) => (
                <RecordDetail
                  id={record.segment ?? id}
                  record={record}
                  tab={tab}
                  requests={displayedRequests.get(record.segment ?? id) ?? []}
                  transfer={transfer}
                />
              )}
            />
          )}
    </div>
  )
  const network = codex?.runId
    ? currentEvents.findLast((e) => e.kind === 'network' && e.turn === codex.runId)
    : undefined
  return {
    results: { ...results, inspect },
    inspectHandoff: (handoffId: string) => {
      setFocus({ conversation: id, id: 'handoff:' + handoffId })
      setActive(true)
    },
    inspectTiming: () => {
      const task = currentEvents.findLast((e) => e.turnTiming && e.state === 'running')
      if (task) inspect(task)
    },
    networkStatus: network?.status,
    networkRetries: network?.retries,
    activeNetworkRetries: network?.state === 'retrying' ? network.retries : undefined,
    inspectNetwork: () => {
      if (network) inspect(network)
    },
    ...find,
    tabs,
    panel: hasTabs && panel,
    chatProps: {
      id: key + '-messages',
      role: hasTabs ? 'tabpanel' : undefined,
      'aria-labelledby': hasTabs ? key + '-chat' : undefined,
      hidden: active,
      ref: chat,
      className: 'conversation-chat',
    },
    notice: missing && <p role="status">{missing}</p>,
    summary: (turn: string) => {
      const records = tools.get(turn)
      return records && <ToolSummary id={records[0]?.segment ?? id} records={records} inspect={inspect} />
    },
  }
}
