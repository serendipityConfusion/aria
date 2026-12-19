import type { ReactNode } from 'react'
import { LogOut, MessageCircle, PanelLeft, Plus, Settings2, Trash2 } from 'lucide-react'
import type { CodexSummary, ConversationItem, SessionInfo } from '@aria/contracts'
import { AgentRow } from '../CodexAgent'
import { Brand } from '../Brand'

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
  onDelete,
  localCore,
  pluginButton,
  deviceButton,
  macSettings,
  hasSettings,
  openDevices,
  authMode,
  leave,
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
  onDelete: (item: ConversationItem) => void
  localCore: boolean
  pluginButton: ReactNode
  deviceButton: ReactNode
  macSettings: ReactNode
  hasSettings: boolean
  openDevices: () => void
  authMode: SessionInfo['authMode']
  leave: () => void
}) {
  if (!side) return null
  const historyRows = [
    ...items.map((item) => ({ updated: item.updated ?? 0, item, agent: null })),
    ...agents.items.map((agent) => ({ updated: agent.updated, item: null, agent })),
  ].sort((a, b) => b.updated - a.updated)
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
        <button className="new" onClick={create}>
          <Plus />
          新对话
        </button>
        <h2>最近对话</h2>
        <nav aria-label="最近对话">
          {agents.error && <small role="alert">{agents.error}</small>}
          {historyRows.map(({ item: i, agent }) =>
            agent ? (
              <AgentRow key={agent.id} s={agent} current={agentId} select={selectAgent} />
            ) : (
              <div className={'conversation-row' + (currentId === i.conversationId ? ' selected' : '')} key={i.conversationId}>
                <button
                  title={i.title}
                  aria-current={currentId === i.conversationId ? 'page' : undefined}
                  onClick={() => select(i.conversationId)}
                >
                  <MessageCircle />
                  <span>{i.title}</span>
                </button>
                <button
                  className="delete-conversation"
                  title="删除对话"
                  disabled={sending || (locked && i.conversationId === currentId)}
                  aria-label={'删除对话 ' + i.title}
                  onClick={() => onDelete(i)}
                >
                  <Trash2 />
                </button>
              </div>
            ),
          )}
          {!historyRows.length && <small className="empty-chats">对话会保存在这里</small>}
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
          {authMode === 'passkey' && (
            <button title="退出登录" aria-label="退出登录" onClick={leave}>
              <LogOut />
            </button>
          )}
        </footer>
      </aside>
    </>
  )
}
