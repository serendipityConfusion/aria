import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AuditItem, ChatSnapshot, CodexSnapshot, ModelAttempt } from '@aria/contracts'
import { stepInfo } from '../Progress'
import { api, message } from '../api'
import type { Transfer } from '../handoff/useHandoff'
import { projectDirect, projectCodex } from './project'
import { RecordDetail } from './RecordDetail'
import { TraceView } from './TraceView'
import { ToolSummary } from './ToolSummary'
import type { TraceEvent } from './types'
import './conversation.css'

type Source = {
  id: string
  transfer: Transfer
  hasTabs: boolean
  active: boolean
  setActive: (value: boolean) => void
  error: string
} & (
  | { engine: 'direct'; snapshot: ChatSnapshot | undefined; requests: ModelAttempt[]; offline: boolean }
  | { engine: 'codex'; snapshot: CodexSnapshot | undefined }
)

function useAudit(id: string, last: number | undefined, active: boolean) {
  const [loaded, setLoaded] = useState<{ id: string; rows?: AuditItem[]; error?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!id || last === undefined || !active) return
    let disposed = false
    api<AuditItem[]>('conversations/' + encodeURIComponent(id) + '/audit')
      .then((rows) => {
        if (!disposed) setLoaded({ id, rows })
      })
      .catch((e) => {
        if (!disposed) setLoaded({ id, error: message(e) })
      })
    return () => {
      disposed = true
    }
  }, [id, last, retry, active])
  const current = loaded?.id === id ? loaded : undefined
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
  ) : last !== undefined && !current ? (
    <p role="status">正在加载审计记录…</p>
  ) : null
  return { rows: current?.rows, status }
}

export function useTrace(source: Source) {
  const { id, hasTabs, setActive, error, transfer } = source
  const handoffs = transfer.links
  const active = hasTabs && source.active
  const direct = source.engine === 'direct' ? source.snapshot : undefined
  const codex = source.engine === 'codex' ? source.snapshot : undefined
  const requests = source.engine === 'direct' ? source.requests : undefined
  const task = direct?.task
  const pending = !!(
    task?.stepBudget?.continueId ||
    task?.permission ||
    task?.write ||
    task?.fileChoices ||
    codex?.waiting ||
    codex?.calendar ||
    codex?.devicePermission ||
    codex?.approvals.length
  )
  // Old snapshots may contain only an audit denial, without a matching tool.call.
  const last = direct?.events.findLast((e) => /^(tool|write|permission)\./.test(e.type))?.seq ?? direct?.lastEventSeq
  const audit = useAudit(id, last, active)
  const events = useMemo(
    () =>
      direct
        ? projectDirect({ ...direct, handoffs }, requests, audit.rows, id).map((row) =>
            row.kind === 'step' && row.events?.length
              ? { ...row, title: stepInfo(row.events).title, subject: '' }
              : row,
          )
        : codex
          ? projectCodex({ ...codex, handoffs })
          : [],
    [direct, requests, audit.rows, codex, id, handoffs],
  )
  const displayedRequests = useMemo(() => events.flatMap((row) => row.model ?? []), [events])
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
    if (direct) for (const m of direct.messages) if (m.role === 'user') names.set(String(m.seq), m.content)
    if (codex) {
      const seen = new Set<string>()
      for (const e of codex.entries)
        if (!e.agent && e.kind === 'user' && (!e.turnId || !seen.has(e.turnId))) {
          names.set(e.id, e.text)
          if (e.turnId) seen.add(e.turnId)
        }
    }
    return names
  }, [direct, codex])

  const key = useId()
  const chat = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<{ conversation: string; id: string } | null>(null)
  const [visited, setVisited] = useState<string>()
  const target = useRef<TraceEvent | 'approval' | null>(null)
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    setFocus(null)
    setMissing(false)
    target.current = null
  }, [id])
  useEffect(() => {
    if (!active) return
    setVisited(id)
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || document.querySelector('dialog:modal')) return
      setActive(false)
      document.getElementById(key + '-chat')?.focus()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [id, active, key, setActive])
  function jump(event: TraceEvent | 'approval') {
    target.current = event
    setActive(false)
  }
  useLayoutEffect(() => {
    const event = target.current
    if (active || !event) return
    target.current = null
    const selector =
      event === 'approval'
        ? '.approval,.agent-approval,.report-help,.step-pause'
        : event.isTool
          ? '[data-event="' + CSS.escape(event.id) + '"]'
          : '[data-turn="' + CSS.escape(event.turn) + '"]'
    const node = chat.current?.querySelector<HTMLElement>(selector)
    setMissing(!node)
    if (!node) return
    if (node instanceof HTMLDetailsElement) {
      const group = node.closest('details.tool-group')
      if (group instanceof HTMLDetailsElement) group.open = true
      node.open = true
      node.querySelector('summary')?.focus({ preventScroll: true })
    } else {
      node.tabIndex = -1
      node.focus({ preventScroll: true })
    }
    node.scrollIntoView({ block: 'center' })
  }, [active])

  function inspect(event: TraceEvent) {
    setFocus({ conversation: id, id: event.id })
    setActive(true)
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
        调用链路{pending && <span aria-label="待处理" />}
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
      {pending && (
        <button className="trace-pending" onClick={() => jump('approval')}>
          {task?.stepBudget?.continueId ? '返回对话继续执行' : '返回对话处理待确认操作'}
        </button>
      )}
      {source.engine === 'direct' && source.offline && <p role="status">正在重连，调用链路可能有延迟。</p>}
      {active && error && <p role="alert">{error}</p>}
      {codex?.truncated && <p role="status">仅保留最近记录，早期步骤可能缺失。</p>}
      {active && audit.status}
      {id && !source.snapshot
        ? !error && <p role="status">正在加载调用链路…</p>
        : (active || visited === id) && (
            <TraceView
              key={id}
              active={active}
              events={events}
              turns={turns}
              focus={focus?.conversation === id ? focus : null}
              onReturn={jump}
              renderDetail={(record, tab) => (
                <RecordDetail id={id} record={record} tab={tab} requests={displayedRequests} transfer={transfer} />
              )}
            />
          )}
    </div>
  )
  return {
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
    notice: missing && <p role="status">原记录已不可用，无法定位。</p>,
    summary: (turn: string) => {
      const records = tools.get(turn)
      return records && <ToolSummary id={id} records={records} inspect={inspect} />
    },
  }
}
