import { visibleHistory } from './efficiency'
import { composing } from '../dialog'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Command,
  Search,
  X,
  Star,
  BookOpen,
  ListChecks,
  Archive,
  Ellipsis,
  MessageCircle,
  PanelLeft,
  Plus,
} from 'lucide-react'
import type { CodexSummary, ConversationItem } from '@aria/contracts'
import { AgentButton, working } from '../CodexAgent'
import { QuickMenu } from '../QuickMenu'
import { HistoryActions, type HistoryControls } from './HistoryActions'
import { Appearance } from '../Appearance'
import { Brand } from '../Brand'
import { useLocalDay } from '../useLocalDay'

export function ChatSidebar({
  commands,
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
  tasks,
  pending,
  projectNotes,
  settingsMenu,
}: {
  commands: () => void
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
  tasks: () => void
  pending: number
  projectNotes: (() => void) | undefined
  settingsMenu: ReactNode
}) {
  const [archived, setArchived] = useState(false)
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const collapse = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (side && innerWidth <= 760) collapse.current?.focus({ preventScroll: true })
  }, [side])
  const today = useLocalDay()
  if (!side) return null
  const yesterday = new Date(today).setHours(-24)
  const period = (updated = 0) => (updated >= today ? '今天' : updated >= yesterday ? '昨天' : '更早')
  const rows = [...items, ...agents.items]
  const all = visibleHistory(rows)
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
          <button
            aria-label="命令面板"
            title="命令面板 (⌘K / Ctrl K)"
            aria-keyshortcuts="Meta+k Control+k"
            onClick={commands}
          >
            <Command />
          </button>
          <button ref={collapse} aria-label="收起侧栏" title="收起侧栏" onClick={close}>
            <PanelLeft />
          </button>
        </header>
        <button
          className="new"
          onClick={() => {
            setArchived(false)
            setQuery('')
            create()
          }}
        >
          <Plus />
          新对话
        </button>
        <div className="side-tools">
          <button className="inbox-toggle" aria-label="任务" aria-description={pending + ' 项待处理'} onClick={tasks}>
            <ListChecks />
            任务
            {pending > 0 && <span>{pending}</span>}
          </button>
          {projectNotes && (
            <button className="inbox-toggle" onClick={projectNotes}>
              <BookOpen />
              项目记忆
            </button>
          )}
        </div>
        <div className="history-tabs" role="group" aria-label="对话列表">
          <button
            aria-pressed={!archived}
            onClick={() => {
              setArchived(false)
            }}
          >
            最近对话
          </button>
          <button
            aria-pressed={archived}
            onClick={() => {
              setArchived(true)
            }}
          >
            <Archive />
            已归档{count > 0 && <span>{count}</span>}
          </button>
        </div>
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
        <footer>
          {settingsMenu}
          <Appearance />
        </footer>
      </aside>
    </>
  )
}
