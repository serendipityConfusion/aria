import { Output } from './chat/Output'
import { useEffect, useState } from 'react'
import type { ToolCallDetail, TimelineEvent } from '@aria/contracts'
import { display } from './trace/display'
import { retryPlan } from './trace/timeline'
import { api, message, localCore, remote } from './api'

const states = {
  pending: '待派发',
  running: '执行中',
  retrying: '等待重试',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
}

type Tab = '概览' | '参数' | '结果' | '计时'
function Content({ detail, events, tab }: { detail: ToolCallDetail; events: TimelineEvent[]; tab: Tab }) {
  const overview = tab === '概览'
  const { attempts, policy, params, result } = detail
  return (
    <>
      {overview && (
        <p>
          {detail.target === 'device' ? '个人电脑' : localCore && !remote ? '本机运行端' : '服务端'} · {detail.toolId} v
          {detail.version} · {states[detail.status]}
          {detail.code && detail.code !== 'OK' ? ' · ' + detail.code : ''}
        </p>
      )}
      {overview && typeof result?.退出码 === 'number' && (
        <p>
          退出码 {result.退出码} · {result.退出码 === 0 ? '执行成功' : '命令返回错误'} · 耗时{' '}
          {attempts.reduce((n, a) => n + (a.durationMs ?? 0), 0)} ms
        </p>
      )}
      {overview && detail.selected && (
        <p>自动选读{detail.selected.line ? ' · 检索命中第 ' + detail.selected.line + ' 行' : ''}</p>
      )}
      <div className="tool-data">
        {(overview || tab === '参数') && (
          <div>
            <h4>调用参数</h4>
            <Output text={params ? JSON.stringify(params, null, 2) : '未保留有效参数'} />
          </div>
        )}
        {(overview || tab === '结果') && (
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
            <Output
              text={
                result
                  ? JSON.stringify(result, null, 2)
                  : ['pending', 'running', 'retrying'].includes(detail.status)
                    ? '等待结果…'
                    : '无有效结果'
              }
            />
          </div>
        )}
      </div>
      {(overview || tab === '计时') && (
        <>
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
                {retry && ' · ' + retryPlan(retry.data.delayMs)}
              </p>
            )
          })}
        </>
      )}
      {overview && (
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
      )}
    </>
  )
}

// Even allowlisted fields (search terms, filenames, calendar titles) can contain credentials.
function safeFields<T extends NonNullable<ToolCallDetail['result']>>(fields: T | null) {
  if (!fields) return null
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, typeof value === 'string' ? display(value) : value]),
  ) as T
}

function InlineResult({ detail }: { detail: ToolCallDetail }) {
  const { toolId, params, result, selected, status } = detail
  const parts: (string | number | boolean | undefined)[] = []
  if (typeof result?.退出码 === 'number') {
    parts.push(params?.执行方式, params?.操作, '退出码 ' + result.退出码, result.截断 === '是' ? '已截断' : undefined)
  } else if (toolId === 'clock.now' || toolId === 'weather.query') {
    parts.push(result?.city ?? params?.city, result?.time, result?.zone, result?.condition)
    if (result?.temperature != null) parts.push(result.temperature + ' ℃')
  } else if (toolId.startsWith('calendar.')) {
    parts.push(params?.calendar)
    if (params?.start && params.end) parts.push(params.start + ' 至 ' + params.end + '（上海时间）')
    if (params?.reminder != null)
      parts.push(params.reminder === 0 ? '开始时提醒' : '提前 ' + params.reminder + ' 分钟提醒')
    if (result?.manual) parts.push('已手动核对')
    if (result?.receiptId) parts.push('已收到回执')
  } else {
    const mode = params?.mode
    if (toolId === 'files.write')
      parts.push(mode === 'append' ? '追加' : mode === 'replace' ? '替换' : mode === 'create' ? '新建' : undefined)
    parts.push(params?.relativePath)
    if (selected?.line) parts.push('命中第 ' + selected.line + ' 行')
    if (result?.bytes != null) parts.push(result.bytes + ' 字节')
    if (result?.count != null) parts.push(result.count + ' 项', result.range)
    if (result?.directories != null) parts.push(result.directories + ' 个子目录')
    if (result?.kind) parts.push(result.kind, result.modified)
  }
  const readable = parts.filter((value) => value != null && value !== '').join(' · ')
  if (readable) return <p>{readable}</p>
  if (status === 'failed' || status === 'cancelled') return null
  return <p>{status === 'succeeded' ? '未记录可展示的结果' : '等待结果…'}</p>
}

export function ToolDetails({
  conversationId,
  callId,
  toolId,
  tab,
  inline,
  events,
}: {
  conversationId: string
  callId: string
  toolId: string
  tab: Tab
  inline: boolean
  events: TimelineEvent[]
}) {
  const [detail, setDetail] = useState<ToolCallDetail>()
  const [failure, setFailure] = useState('')
  const [retry, setRetry] = useState(0)
  const lastSeq = events.at(-1)?.seq
  useEffect(() => {
    let disposed = false
    setFailure('')
    api<ToolCallDetail>('conversations/' + encodeURIComponent(conversationId) + '/tools/' + encodeURIComponent(callId))
      .then((next) => {
        if (!disposed) setDetail({ ...next, params: safeFields(next.params), result: safeFields(next.result) })
      })
      .catch((e) => {
        if (!disposed) setFailure(message(e))
      })
    return () => {
      disposed = true
    }
  }, [conversationId, callId, lastSeq, retry])

  return (
    <section className="tool-details" aria-label={toolId + ' 调用明细'}>
      {failure ? (
        <p role="alert">
          {failure} <button onClick={() => setRetry(retry + 1)}>重新加载</button>
        </p>
      ) : detail && inline ? (
        <InlineResult detail={detail} />
      ) : detail ? (
        <Content detail={detail} events={events} tab={tab} />
      ) : (
        <p role="status">正在读取调用记录…</p>
      )}
    </section>
  )
}
