import type { HandoffStatus } from '@aria/contracts'
import type { Transfer } from './useHandoff'
import './handoff.css'

type Props = { reopen?: (() => void) | undefined; transfer: Transfer; inspect: (id: string) => void }
export function HandoffBanner({ transfer, inspect, reopen }: Props) {
  return (
    <>
      {transfer.incoming && <Link inspect={inspect} status={transfer.incoming} incoming transfer={transfer} />}
      {transfer.status && <Link reopen={reopen} inspect={inspect} status={transfer.status} transfer={transfer} />}
      {!transfer.draft && transfer.error && <p role="alert">{transfer.error}</p>}
    </>
  )
}
function Link({ reopen, status, incoming, transfer, inspect }: Props & { status: HandoffStatus; incoming?: boolean }) {
  if (incoming && status.inline && status.delivery !== 'unknown' && status.delivery !== 'bound') return null
  const end = incoming ? status.from : status.targetRemoved ? undefined : status.to
  return (
    <div className="handoff-banner" role="status">
      {status.status === 'departed' ? (
        <>
          <span>
            {incoming
              ? !end
                ? '已接手'
                : end.engine === 'codex'
                  ? '接手自 Codex'
                  : '接手自 Aria 直连'
              : '已交接 · 原对话只读'}{' '}
            · {status.contextChars} 字{status.truncated ? ' · 已截断' : ''}
            {incoming && status.delivery === 'unknown' ? (
              <small>无法核实首条消息的发送结果。请先查看任务记录，本对话不会重发。</small>
            ) : incoming && status.delivery === 'bound' ? (
              <small>正在核对首条消息的发送结果…</small>
            ) : (
              incoming &&
              status.awaitingMessage && (
                <small>下条消息将附带摘要。发送前可更换模型。首轮暂停自动记忆，同轮多次模型请求可能都包含摘要。</small>
              )
            )}
          </span>
          {status.inline && incoming ? null : end ? (
            <button disabled={transfer.busy} onClick={() => void transfer.check(status, incoming ? 'from' : 'to')}>
              {incoming ? '查看原对话' : '打开新对话'}
            </button>
          ) : (
            <span>关联对话已删除</span>
          )}
        </>
      ) : status.status === 'pending' ? (
        <>
          <span>正在等待当前任务结束</span>
          <button disabled={transfer.busy} onClick={() => void transfer.check(status, 'cancel')}>
            取消交接
          </button>
        </>
      ) : status.status === 'departing' ? (
        status.code === 'RESULT_UNKNOWN' ? (
          '交接结果待核对，请查看交接记录，暂勿重复操作。'
        ) : (
          '正在核对交接结果…'
        )
      ) : status.status === 'failed' ? (
        <>
          <span>交接未完成，请核对来源和接收方后重新预览。</span>
          {reopen && <button onClick={reopen}>重新选择模型</button>}
        </>
      ) : (
        '已取消交接'
      )}
      {(incoming
        ? status.delivery === 'unknown' || status.delivery === 'bound'
        : ['departing', 'pending', 'failed'].includes(status.status)) && (
        <button onClick={() => inspect(status.handoffId)}>查看交接记录</button>
      )}
    </div>
  )
}
