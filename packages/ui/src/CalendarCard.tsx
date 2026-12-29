import { CalendarDays } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { WriteAction, WriteCard } from '@aria/contracts'
import { api, message } from './api'
import { pendingId } from './trace/pending'

const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
export function CalendarCard({
  card,
  id,
  onAction,
  todo = false,
}: {
  card: WriteCard
  todo?: boolean
  id: string
  onAction?: (action: WriteAction) => Promise<void>
}) {
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [manual, setManual] = useState<'succeeded' | 'not_executed'>()
  const pending = card.phase === 'reconciling'
  const prepared = card.phase === 'prepared'
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  async function act(choice: WriteAction['choice']) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const body: WriteAction = { actionId: crypto.randomUUID(), callId: card.callId, revision: card.revision, choice }
      if (onAction) await onAction(body)
      else await api('conversations/' + encodeURIComponent(id) + '/actions', body)
      if (choice === 'reconcile') setNotice('已请求核对。取得可靠结果后，此卡片会自动更新。')
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const seconds = Math.max(0, Math.ceil((card.expiresAt - now) / 1000))
  return (
    <section
      className="approval calendar-card"
      data-pending={prepared || pending ? pendingId.calendar(card) : undefined}
      aria-label="日程确认"
    >
      <strong>
        <CalendarDays />
        {pending ? '日程待核对' : prepared ? '请确认创建日程' : '正在创建日程'}
      </strong>
      <p>{card.title}</p>
      {busy && <p role="status">正在提交，请等待日历回执…</p>}
      {card.reminder !== undefined && (
        <p>系统日历提醒 · {card.reminder === 0 ? '开始时' : '提前 ' + card.reminder + ' 分钟'}</p>
      )}
      <p>
        {time.formatRange(card.start, card.end)} · 上海时间 · {(card.end - card.start) / 60000} 分钟
      </p>
      <p>
        {card.device} / {card.calendar} · 策略 {card.policyRevision}
      </p>
      {prepared ? (
        <>
          <p>将在上方日历中添加一条日程。创建后需在系统日历手动删除。{!todo && '发送新消息会作废本次确认。'}</p>
          <p>
            {seconds
              ? '确认有效期还剩 ' + Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒'
              : '确认已过期，请重新提交。'}
          </p>
          <button disabled={busy || !seconds} className="grant" onClick={() => act('confirm')}>
            确认创建
          </button>
          <button disabled={busy} onClick={() => act('edit')}>
            修改日程
          </button>
          <button disabled={busy} onClick={() => act('cancel')}>
            取消创建
          </button>
        </>
      ) : pending ? (
        <>
          <p>尚未取得可靠回执。请让原电脑保持在线。系统只查询原调用，不会重复创建。</p>
          <button disabled={busy} className="grant" onClick={() => act('reconcile')}>
            核对回执
          </button>
          {now > card.manualAfter &&
            (!manual ? (
              <>
                <p>如果无法自动核实，请先打开系统日历，核对标题、时间和日历，再标记结果。</p>
                <button disabled={busy} onClick={() => setManual('succeeded')}>
                  已查到日程
                </button>
                <button disabled={busy} onClick={() => setManual('not_executed')}>
                  确认未创建
                </button>
              </>
            ) : (
              <>
                <p role="alert">
                  人工标记为{manual === 'succeeded' ? '已创建' : '未创建'}后将停止核对，不会修改系统日历。
                </p>
                <button disabled={busy} onClick={() => act(manual)}>
                  确认人工结案
                </button>
                <button disabled={busy} onClick={() => setManual(undefined)}>
                  返回
                </button>
              </>
            ))}
        </>
      ) : (
        <p>正在等待电脑回执。可以关闭窗口，进度会保留。</p>
      )}
      {notice && pending && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
