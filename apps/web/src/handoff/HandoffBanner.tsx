import type { HandoffStatus } from '@aria/contracts'
import './handoff.css'

export function HandoffBanner({
  status,
  incoming,
  open,
  cancel,
}: {
  status: HandoffStatus
  incoming?: boolean
  open: (id: string) => void
  cancel?: () => void
}) {
  const end = incoming ? status.from : status.to
  return (
    <div className="handoff-banner" role="status">
      {status.status === 'departed' ? (
        <>
          <span>
            {incoming ? '接手自 Codex' : '已交接 · 原对话只读'} · {status.contextChars} 字
            {status.truncated ? ' · 已截断' : ''}
            {incoming && status.awaitingMessage && (
              <small>下条消息将附带摘要。首轮暂停自动记忆，同轮多次模型请求可能都包含摘要。</small>
            )}
          </span>
          {end ? (
            <button onClick={() => open(end.conversationId)}>{incoming ? '查看原对话' : '打开新对话'}</button>
          ) : (
            <span>关联对话已删除</span>
          )}
        </>
      ) : status.status === 'pending' ? (
        <>
          <span>正在等待当前任务结束</span>
          <button onClick={cancel}>取消交接</button>
        </>
      ) : status.status === 'departing' ? (
        '正在核对交接结果…'
      ) : status.status === 'failed' ? (
        '交接未完成，请核对来源和接收方后重新预览。'
      ) : (
        '已取消交接'
      )}
    </div>
  )
}
