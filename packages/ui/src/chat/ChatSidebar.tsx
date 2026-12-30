import { RunCenter } from './RunCenter'
import { ShellJobs } from './ShellJobs'
import { localCore, remote } from '../api'
import { useEffect, useState, type ReactNode } from 'react'
import { Workflow, ListChecks, Archive, Ellipsis, MessageCircle, PanelLeft, Plus } from 'lucide-react'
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
            setInbox(false)
            setArchived(false)
            create()
          }}
        >
          <Plus />
          新对话
        </button>
        <button
          className="inbox-toggle"
          aria-pressed={inbox}
          onClick={() => {
            setInbox(!inbox)
            refresh()
          }}
        >
          <ListChecks />
          待处理<span>{pendingRows.length}</span>
        </button>
        {flows && (
          <button className="inbox-toggle" onClick={flows}>
            <Workflow />
            工作流
          </button>
        )}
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
        )}
        <footer>
          {settingsMenu}
          <Appearance />
        </footer>
      </aside>
    </>
  )
}
