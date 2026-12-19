import { useEffect, useId, useState } from 'react'
import { ChevronDown, Wrench } from 'lucide-react'
import type { ToolCallDetail, TimelineEvent } from '@aria/contracts'
import { api, message, localCore, remote } from './api'

const states = {
  pending: '待派发',
  running: '执行中',
  retrying: '等待重试',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
}

function Content({ detail, events }: { detail: ToolCallDetail; events: TimelineEvent[] }) {
  const { attempts, policy, params, result } = detail
  return (
    <>
      <p>
        {detail.target === 'device' ? '个人电脑' : localCore && !remote ? '本机运行端' : '服务端'} · {detail.toolId} v
        {detail.version} · {states[detail.status]}
        {detail.code && detail.code !== 'OK' ? ' · ' + detail.code : ''}
      </p>
      {detail.selected && <p>自动选读{detail.selected.line ? ' · 检索命中第 ' + detail.selected.line + ' 行' : ''}</p>}
      <div className="tool-data">
        <div>
          <h4>调用参数</h4>
          <pre>{params ? JSON.stringify(params, null, 2) : '未保留有效参数'}</pre>
        </div>
        <div>
          <h4>
            {['files.list', 'files.stat', 'files.count', 'files.write'].includes(detail.toolId)
              ? '结果摘要'
              : ['files.search', 'reports.search'].includes(detail.toolId)
                ? '检索结果（仅展示数量和范围）'
                : detail.toolId.startsWith('calendar.')
                  ? '日历结果（上海时间）'
                  : detail.target === 'device'
                    ? '返回结果（仅展示字节数）'
                    : '返回结果'}
          </h4>
          <pre>
            {result
              ? JSON.stringify(result, null, 2)
              : ['pending', 'running', 'retrying'].includes(detail.status)
                ? '等待结果…'
                : '无有效结果'}
          </pre>
        </div>
      </div>
      <h4>执行记录</h4>
      {attempts.length === 0 && <p>{detail.status === 'pending' ? '正在准备' : '未派发'}</p>}
      {attempts.map((a) => {
        const retry = events.find((e) => e.type === 'tool.retry' && e.data.attempt === a.attempt)
        return (
          <p key={a.attempt}>
            第 {a.attempt} 次 · {new Date(a.startedAt).toLocaleString()} ·{' '}
            {a.durationMs === null ? '执行中' : a.durationMs + ' ms'}
            {a.phase === 'dispatch' ? ' · 派发' : a.phase === 'execution' ? ' · 执行' : ''}
            {a.code && ' · ' + (a.code === 'OK' ? '成功' : a.code)}
            {retry && ' · ' + Number(retry.data.delayMs) / 1000 + ' 秒后重试'}
          </p>
        )
      })}
      <div className="tool-meta">
        <p>
          技能 {detail.skillId} · 策略版本 {detail.policyRevision}
        </p>
        <p>
          派发超时 {policy.dispatchTimeoutMs / 1000} 秒 · 执行超时 {policy.executionTimeoutMs / 1000} 秒 · 最多重试{' '}
          {policy.maxRetries} 次
        </p>
        <p>
          调用编号 <code>{detail.callId}</code>
        </p>
      </div>
    </>
  )
}

export function ToolDetails({
  conversationId,
  call,
  events,
}: {
  conversationId: string
  call: TimelineEvent
  events: TimelineEvent[]
}) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<ToolCallDetail>()
  const [failure, setFailure] = useState('')
  const [retry, setRetry] = useState(0)
  const panelId = useId()
  const callId = String(call.data.callId)
  const toolId = String(call.data.toolId)
  const lastSeq = events.at(-1)?.seq
  useEffect(() => {
    if (!open) return
    let disposed = false
    setFailure('')
    api<ToolCallDetail>('conversations/' + encodeURIComponent(conversationId) + '/tools/' + encodeURIComponent(callId))
      .then((next) => {
        if (!disposed) setDetail(next)
      })
      .catch((e) => {
        if (!disposed) setFailure(message(e))
      })
    return () => {
      disposed = true
    }
  }, [conversationId, callId, open, lastSeq, retry])

  return (
    <div className="tool-details">
      <button
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          setDetail(undefined)
          setOpen(!open)
        }}
      >
        <Wrench />
        <code>{toolId}</code>
        <span>调用明细</span>
        <ChevronDown className={open ? 'up' : ''} />
      </button>
      {open && (
        <section id={panelId} aria-label={toolId + ' 调用明细'}>
          {failure ? (
            <p role="alert">
              {failure} <button onClick={() => setRetry(retry + 1)}>重新加载</button>
            </p>
          ) : detail ? (
            <Content detail={detail} events={events} />
          ) : (
            <p role="status">正在读取调用记录…</p>
          )}
        </section>
      )}
    </div>
  )
}
