import { composing } from '../dialog'
import { RunCenter } from './RunCenter'
import { ShellJobs } from './ShellJobs'
import { localCore, remote } from '../api'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Search, X, Star, Workflow, ListChecks, Archive, Ellipsis, MessageCircle, PanelLeft, Plus } from 'lucide-react'
import type { CodexSummary, ConversationItem } from '@aria/contracts'
import { AgentButton, working } from '../CodexAgent'
import { QuickMenu } from '../QuickMenu'
import { HistoryActions, type HistoryControls } from './HistoryActions'
import { Appearance } from '../Appearance'
import { Brand } from '../Brand'

function localMidnight() {
  return new Date().setHours(0, 0, 0, 0)
}

export function ChatSidebar({
  side,
  close,
  create,
  select,
  selectAgent,
  items,
  agents,
  currentId,
  agentId,
  sending,
  locked,
  controls,
  flows,
  settingsMenu,
  permissions,
  refresh,
  locatePending,
}: {
  side: boolean
  close: () => void
  create: () => void
  select: (id: string) => void
  selectAgent: (key: string) => void
  items: ConversationItem[]
  agents: { items: CodexSummary[]; error: string }
  currentId: string
  agentId: string
  sending: boolean
  locked: boolean
  controls: HistoryControls
  permissions: (() => void) | undefined
  refresh: () => void
  locatePending: (id: string, agent: boolean) => void
  flows: (() => void) | undefined
  settingsMenu: ReactNode
}) {
  const [inbox, setInbox] = useState(false)
  const [archived, setArchived] = useState(false)
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const collapse = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (side && innerWidth <= 760) collapse.current?.focus({ preventScroll: true })
  }, [side])
  const [today, setToday] = useState(localMidnight)
  useEffect(() => {
    const next = new Date(today).setHours(24)
    const timer = window.setTimeout(() => setToday(localMidnight()), next - Date.now())
    return () => window.clearTimeout(timer)
  }, [today])
  if (!side) return null
  const yesterday = new Date(today).setHours(-24)
  const period = (updated = 0) => (updated >= today ? '今天' : updated >= yesterday ? '昨天' : '更早')
  const rows = [...items, ...agents.items]
  const sources = new Set<string>()
  for (const row of rows) {
    for (const link of row.handoffs ?? []) {
      if (
        link.inline &&
        link.status === 'departed' &&
        !link.targetRemoved &&
        link.from &&
        link.to?.conversationId === ('id' in row ? row.id : row.conversationId)
      )
        sources.add(link.from.engine + ':' + link.from.conversationId)
    }
  }
  const all = rows.filter((row) => !sources.has('id' in row ? 'codex:' + row.id : 'direct:' + row.conversationId))
  const labels = {
    permission: '等待授权',
    shell: '确认运行命令',
    write: '确认写入文件',
    calendar: '确认创建日程',
    reconcile: '核对日程回执',
    device: '等待设备',
    retry: '失败待恢复',
    input: '等待补充',
    paused: '任务已暂停',
    files: '选择文件',
  }
  const pendingRows = rows
    .flatMap((row) => {
      const label =
        'id' in row
          ? row.waiting
            ? 'Codex 待确认'
            : row.status === 'interrupted'
              ? 'Codex 已中断'
              : ''
          : row.attention
            ? labels[row.attention]
            : ''
      return label ? [{ row, label }] : []
    })
    .sort((a, b) => (b.row.updated ?? 0) - (a.row.updated ?? 0))
  const count = all.filter((row) => row.archived).length
  const term = query.trim().toLowerCase()

  const historyRows = all
    .filter((row) => !!row.archived === archived && (!term || row.title.toLowerCase().includes(term)))
    .map((item) => ({ item, day: controls.favorites.has(item) ? '收藏' : period(item.updated) }))
    .sort(
      (a, b) => Number(b.day === '收藏') - Number(a.day === '收藏') || (b.item.updated ?? 0) - (a.item.updated ?? 0),
    )
  return (
    <>
      <button className="scrim" aria-label="关闭会话列表" onClick={close} />
      <aside
        aria-label="对话侧栏"
        onKeyDown={(e) => {
          if (
            e.key === 'Escape' &&
            !e.defaultPrevented &&
            !composing(e.nativeEvent) &&
            innerWidth <= 760 &&
            !document.querySelector('dialog:modal')
          ) {
            e.preventDefault()
            close()
          }
        }}
      >
        <header>
          <Brand />
          <button ref={collapse} aria-label="收起侧栏" title="收起侧栏" onClick={close}>
            <PanelLeft />
          </button>
        </header>
        <button
          className="new"
          onClick={() => {
            setInbox(false)
            setArchived(false)
            setQuery('')
            create()
          }}
        >
          <Plus />
          新对话
        </button>
        <div className="side-tools">
          <button
            className="inbox-toggle"
            aria-pressed={inbox}
            onClick={() => {
              setInbox(!inbox)
              refresh()
            }}
          >
            <ListChecks />
            待处理<span data-active={pendingRows.length > 0}>{pendingRows.length}</span>
          </button>
          {flows && (
            <button className="inbox-toggle" onClick={flows}>
              <Workflow />
              工作流
            </button>
          )}
        </div>
        <div className="history-tabs" role="group" aria-label="对话列表">
          <button
            aria-pressed={!inbox && !archived}
            onClick={() => {
              setInbox(false)
              setArchived(false)
            }}
          >
            最近对话
          </button>
          <button
            aria-pressed={!inbox && archived}
            onClick={() => {
              setInbox(false)
              setArchived(true)
            }}
          >
            <Archive />
            已归档{count > 0 && <span>{count}</span>}
          </button>
        </div>
        {inbox ? (
          <nav aria-label="待处理事项" className="inbox-list">
            {localCore && !remote && <RunCenter items={items} select={select} />}
            {localCore && !remote && <ShellJobs items={items} select={select} />}
            {agents.error && <small role="alert">{agents.error}</small>}
            {!pendingRows.length && <small className="empty-chats">暂无需要确认或恢复的事项</small>}
            {pendingRows.map(({ row, label }) => {
              const agent = 'id' in row
              const id = agent ? row.id : row.conversationId
              return (
                <button
                  key={(agent ? 'agent' : 'chat') + id}
                  aria-current={(agent ? agentId : currentId) === id ? 'page' : undefined}
                  onClick={() => {
                    if (agent) selectAgent(id)
                    else select(id)
                    locatePending(id, agent)
                  }}
                >
                  <strong>
                    {label}
                    {row.archived ? ' · 已归档' : ''}
                  </strong>
                  <span>{row.title}</span>
                </button>
              )
            })}
            {permissions && <button onClick={permissions}>授权记录与撤销</button>}
          </nav>
        ) : (
          <>
            <div className="history-search">
              <Search aria-hidden="true" />
              <input
                ref={search}
                type="search"
                aria-label="搜索对话标题"
                placeholder={archived ? '搜索已归档对话' : '搜索最近对话'}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (composing(e.nativeEvent)) return
                  if (e.key === 'Escape' && query) {
                    e.preventDefault()
                    e.stopPropagation()
                    setQuery('')
                  }
                  if (e.key === 'ArrowDown') {
                    const first = e.currentTarget
                      .closest('aside')
                      ?.querySelector<HTMLButtonElement>('.conversation-row button')
                    if (first) {
                      e.preventDefault()
                      first.focus()
                    }
                  }
                }}
              />
              {query && (
                <button
                  aria-label="清空搜索"
                  title="清空搜索"
                  onClick={() => {
                    setQuery('')
                    search.current?.focus()
                  }}
                >
                  <X />
                </button>
              )}
            </div>
            {controls.favorites.temporary && <small role="status">收藏仅在当前页面有效</small>}
            <nav key={archived ? 'archive' : 'recent'} aria-label={archived ? '已归档' : '最近对话'}>
              {agents.error && <small role="alert">{agents.error}</small>}
              {historyRows.map(({ item, day }, index) => {
                const first = historyRows[index - 1]?.day !== day
                const agent = 'id' in item
                const selected = agent ? agentId === item.id : currentId === item.conversationId
                const pending = agent ? working(item) : selected && locked
                return (
                  <div
                    className={'conversation-row' + (agent ? ' codex-row' : '') + (selected ? ' selected' : '')}
                    data-day={first ? day : undefined}
                    key={agent ? 'agent:' + item.id : item.conversationId}
                  >
                    {agent ? (
                      <AgentButton starred={day === '收藏'} s={item} current={agentId} select={selectAgent} />
                    ) : (
                      <button
                        title={item.title}
                        aria-current={selected ? 'page' : undefined}
                        onClick={() => select(item.conversationId)}
                      >
                        {day === '收藏' ? <Star className="history-star" /> : <MessageCircle />}
                        <span>{item.title}</span>
                      </button>
                    )}
                    <QuickMenu
                      className="history-trigger"
                      label={'对话操作 ' + item.title}
                      below
                      contextOnParent
                      trigger={<Ellipsis />}
                    >
                      {pending && <div className="menu-info">请先结束当前任务或核对写入结果。</div>}
                      <HistoryActions item={item} controls={controls} disabled={sending || pending} />
                    </QuickMenu>
                  </div>
                )
              })}
              {!historyRows.length && (
                <small role="status" className="empty-chats">
                  {term ? '没有匹配的对话' : archived ? '暂无已归档对话' : '对话会保存在这里'}
                </small>
              )}
            </nav>
          </>
        )}
        <footer>
          {settingsMenu}
          <Appearance />
        </footer>
      </aside>
    </>
  )
}
