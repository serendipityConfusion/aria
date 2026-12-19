import { ChevronRight, FileDiff, ListChecks, MessageCircle, Plug, ShieldCheck, SquareTerminal } from 'lucide-react'
import type { CodexEntry, CodexSnapshot } from '@aria/contracts'
import { ActivityPanel } from './ActivityPanel'

export function inChat(e: CodexEntry) {
  return (
    !e.agent &&
    (e.kind === 'user' || e.kind === 'answer' || e.kind === 'notice' || (e.kind === 'plan' && e.title === '建议方案'))
  )
}

function category(e: CodexEntry) {
  switch (e.kind) {
    case 'file':
    case 'diff':
      return '文件'
    case 'approval':
      return '授权'
    case 'command':
    case 'tool':
      return '工具'
    default:
      return '进度'
  }
}

const filters = ['全部', '工具', '文件', '授权', '进度', '异常']
function abnormal(e: CodexEntry) {
  return (
    !!e.status &&
    (['failed', 'declined', 'interrupted', 'blocked', 'stopped'].includes(e.status) ||
      (e.status.startsWith('退出码 ') && e.status !== '退出码 0'))
  )
}

export function blockedPermission(e: CodexEntry) {
  return e.kind === 'tool' && e.status === 'blocked' && e.id.startsWith('aria:')
}

function ActivityEntry({ entry: e }: { entry: CodexEntry }) {
  const Icon =
    e.kind === 'command'
      ? SquareTerminal
      : e.kind === 'plan'
        ? ListChecks
        : { 工具: Plug, 文件: FileDiff, 进度: MessageCircle, 授权: ShieldCheck }[category(e)]
  const status =
    {
      inProgress: '执行中',
      completed: '完成',
      failed: '失败',
      declined: '已拒绝',
      interrupted: '已中断',
      blocked: '已阻止',
      stopped: '已停止',
    }[e.status ?? ''] ?? e.status
  const label = (
    <>
      <Icon />
      <span>
        {e.agent && e.agent + ' · '}
        {e.title || category(e)}
      </span>
      <small>{status}</small>
    </>
  )
  if (!e.text)
    return (
      <div className="agent-step" data-failed={abnormal(e)}>
        <div>{label}</div>
      </div>
    )
  return (
    <details className="agent-step" open={blockedPermission(e)} data-failed={abnormal(e)}>
      <summary>
        <ChevronRight />
        {label}
      </summary>
      <pre>{e.text}</pre>
    </details>
  )
}

export function CodexActivity({ snapshot, close }: { snapshot: CodexSnapshot; close: () => void }) {
  const entries = snapshot.entries.filter((e) => !inChat(e)).reverse()
  return (
    <ActivityPanel title={snapshot.title} filters={filters} close={close} pending={!!snapshot.waiting}>
      {(filter) => {
        const visible = entries.filter(
          (e) =>
            filter === '全部' ||
            (filter === '授权' && blockedPermission(e)) ||
            (filter === '异常' ? abnormal(e) : category(e) === filter),
        )
        return (
          <>
            {snapshot.truncated && <p>这里只保留最近的记录。</p>}
            {visible.length ? (
              <>
                <p className="agent-count">{visible.length} 条记录 · 最新在前</p>
                {visible.map((e) => (
                  <ActivityEntry key={e.id} entry={e} />
                ))}
              </>
            ) : (
              <p className="activity-empty">{filter === '全部' ? '暂无会话活动' : '暂无' + filter + '记录'}</p>
            )}
          </>
        )
      }}
    </ActivityPanel>
  )
}
