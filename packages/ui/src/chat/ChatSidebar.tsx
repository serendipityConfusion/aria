import { useEffect, useState, type ReactNode } from 'react'
import { Archive, Ellipsis, MessageCircle, PanelLeft, Plus, Settings2 } from 'lucide-react'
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
  localCore,
  pluginButton,
  deviceButton,
  macSettings,
  hasSettings,
  openDevices,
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
  localCore: boolean
  pluginButton: ReactNode
  deviceButton: ReactNode
  macSettings: ReactNode
  hasSettings: boolean
  openDevices: () => void
}) {
  const [archived, setArchived] = useState(false)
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
  const count = all.filter((row) => row.archived).length
  const historyRows = all
    .filter((row) => !!row.archived === archived)
    .sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
  return (
    <>
      <button className="scrim" aria-label="关闭会话列表" onClick={close} />
      <aside>
        <header>
          <Brand />
          <button aria-label="收起侧栏" onClick={close}>
            <PanelLeft />
          </button>
        </header>
        <button
          className="new"
          onClick={() => {
            setArchived(false)
            create()
          }}
        >
          <Plus />
          新对话
        </button>
        <div className="history-tabs" role="group" aria-label="对话列表">
          <button aria-pressed={!archived} onClick={() => setArchived(false)}>
            最近对话
          </button>
          <button aria-pressed={archived} onClick={() => setArchived(true)}>
            <Archive />
            已归档{count > 0 && <span>{count}</span>}
          </button>
        </div>
        <nav aria-label={archived ? '已归档' : '最近对话'}>
          {agents.error && <small role="alert">{agents.error}</small>}
          {historyRows.map((item, index) => {
            const day = period(item.updated)
            const first = index === 0 || period(historyRows[index - 1]?.updated) !== day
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
                  <AgentButton s={item} current={agentId} select={selectAgent} />
                ) : (
                  <button
                    title={item.title}
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => select(item.conversationId)}
                  >
                    <MessageCircle />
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
            <small className="empty-chats">{archived ? '暂无已归档对话' : '对话会保存在这里'}</small>
          )}
        </nav>
        {!localCore && pluginButton}
        {!localCore && deviceButton}
        <footer>
          {localCore ? (
            macSettings
          ) : (
            <button
              className="personal-space"
              aria-label="个人空间"
              title="个人空间"
              disabled={!hasSettings || sending}
              onClick={openDevices}
            >
              <span className="avatar" aria-hidden="true">
                我
              </span>
              个人空间
              <Settings2 />
            </button>
          )}
          <Appearance />
        </footer>
      </aside>
    </>
  )
}
