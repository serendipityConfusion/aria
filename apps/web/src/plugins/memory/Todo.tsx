import { useCallback, useEffect, useState } from 'react'
import type {
  PersonalItem,
  PermissionAction,
  PermissionCard,
  ToolCallDetail,
  WriteAction,
  WriteCard,
} from '@aria/contracts'
import { weeklyReview } from '@aria/contracts/personal'
import { api, ApiError, message } from '../../api'
import { Approval } from '../../Devices'
import { CalendarCard } from '../../CalendarCard'
import { Sheet } from './Sheet'
import { ref } from './useMemoryPlugin'

type State = {
  permission: PermissionCard | null
  write: WriteCard | null
  detail: ToolCallDetail | null
  offline: boolean
}
export function TodoCalendar({ item, close }: { item: PersonalItem; close: () => void }) {
  const [state, setState] = useState<State>()
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [start, setStart] = useState(() =>
    new Date(Math.ceil((Date.now() + 3600000) / 1800000) * 1800000 + 28800000).toISOString().slice(0, 16),
  )
  const [duration, setDuration] = useState(30)
  const [reminder, setReminder] = useState('')
  const read = useCallback(
    async (op: string, input: object = {}) => {
      const next = await api<State>('personal/todo', { ...ref(item), op, ...input })
      setState(next)
      setFailure('')
    },
    [item],
  )
  const status = state?.detail?.status
  const pending = status === 'pending' || status === 'running'
  useEffect(() => {
    if (busy || failure || (state && (!pending || state.permission || state.write?.phase === 'prepared'))) return
    const timer = window.setTimeout(() => void read('status').catch((e) => setFailure(message(e))), state ? 1200 : 0)
    return () => window.clearTimeout(timer)
  }, [read, busy, state, pending, failure])
  async function act(action: PermissionAction | WriteAction) {
    setBusy(true)
    try {
      await read('requestId' in action ? 'permission' : 'act', { action })
    } finally {
      setBusy(false)
    }
  }
  const detail = state?.detail
  const late = Date.parse(start + ':00+08:00') - Number(reminder) * 60000 <= Date.now()
  return (
    <Sheet title="待办排期与提醒" close={close} busy={busy}>
      {failure && (
        <p role="alert">
          {failure}{' '}
          <button
            onClick={() => {
              setState(undefined)
              setFailure('')
            }}
          >
            刷新状态
          </button>
        </p>
      )}
      {!state ? (
        !failure && <p>正在核对日历状态…</p>
      ) : state.permission ? (
        <Approval id={item.id} card={state.permission} onAction={act} />
      ) : state.write ? (
        <CalendarCard todo card={state.write} id={item.id} onAction={act} />
      ) : status === 'succeeded' ? (
        <>
          <strong>已排进日历</strong>
          <p>
            {detail?.params?.title} · {String(detail?.params?.start).replace('T', ' ')}（上海时间）
          </p>
          {detail?.params?.reminder !== undefined && (
            <p>{detail.params.reminder === 0 ? '开始时提醒' : '提前 ' + detail.params.reminder + ' 分钟提醒'}</p>
          )}
          <small>本待办不会重复创建日程。若需修改或删除，请前往系统日历。</small>
        </>
      ) : pending ? (
        <p role="status">{state.offline ? '等待电脑上线' : '正在检查空档或核对日历回执…'}</p>
      ) : (
        <>
          {status === 'failed' && detail?.code && <p role="alert">{message(new ApiError(detail.code))}</p>}
          <p>标题使用待办前 80 字。仅在预检通过并确认后写入系统日历。删除或完成待办不会改动已创建的日程。</p>
          <strong>{Array.from(item.text).slice(0, 80).join('')}</strong>
          <label className="memory-kind">
            开始（上海时间）
            <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="memory-kind">
            时长
            <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {[5, 15, 30, 45, 60, 90, 120].map((n) => (
                <option key={n} value={n}>
                  {n} 分钟
                </option>
              ))}
            </select>
          </label>
          <label className="memory-kind">
            系统日历提醒
            <select value={reminder} onChange={(e) => setReminder(e.target.value)}>
              <option value="">不添加提醒</option>
              {[0, 5, 10, 15, 30, 60].map((n) => (
                <option key={n} value={n}>
                  {n === 0 ? '开始时' : '提前 ' + n + ' 分钟'}
                </option>
              ))}
            </select>
          </label>
          {late && <p role="alert">开始和提醒时间都需要晚于现在。</p>}
          <footer>
            <button
              className="memory-primary"
              disabled={!start || busy || late}
              onClick={async () => {
                setBusy(true)
                try {
                  await read('plan', { start, duration, ...(reminder !== '' && { reminder: Number(reminder) }) })
                } catch (e) {
                  setFailure(message(e))
                } finally {
                  setBusy(false)
                }
              }}
            >
              预检空档
            </button>
          </footer>
        </>
      )}
    </Sheet>
  )
}

export function WeeklyReview({ items, close }: { items: PersonalItem[]; close: () => void }) {
  const [review] = useState(() => weeklyReview(items, Date.now()))
  return (
    <Sheet title="待办周回顾" close={close}>
      <p>仅在本机汇总最近 7 天的完成记录和当前未完成事项。</p>
      <textarea aria-label="待办周回顾内容" readOnly rows={12} value={review} onFocus={(e) => e.target.select()} />
    </Sheet>
  )
}
