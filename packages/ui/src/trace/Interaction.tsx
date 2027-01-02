import type { ModelAttempt, ModelTraceDetail } from '@aria/contracts'
import { ArrowDownLeft, ArrowUpRight, Brain, ChevronRight, MessageSquare, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, message } from '../api'
import { CopyButton } from '../CopyButton'
import { display, turnTitle } from './display'
import type { TraceEvent } from './types'

export type ModelTab = '概览' | '输入' | '思考' | '输出' | '计时'
type Select = (row: TraceEvent, tab?: '参数' | '结果') => void

function TextBlock({ label, text, kind }: { label: string; text: string; kind: TraceEvent['kind'] }) {
  const Icon = kind === 'reasoning' ? Brain : kind === 'user' ? UserRound : MessageSquare
  const safe = display(text)
  return (
    <section className="trace-text" data-kind={kind} aria-label={label}>
      <header>
        <Icon />
        <strong>{label}</strong>
        {safe && <CopyButton label={'复制' + label} text={safe} />}
      </header>
      <div dir="auto">{safe || '暂无内容'}</div>
    </section>
  )
}

export function MessageDetail({ row }: { row: TraceEvent }) {
  const { seq, text, model } = row.message!
  return (
    <div className="trace-interaction">
      {model && <small>本轮模型 · {model}</small>}
      {row.entry?.agent && <small>执行者 · {row.entry.agent}</small>}
      <TextBlock label={row.title + (seq ? ' #' + seq : '')} text={text} kind={row.kind} />
    </div>
  )
}

function useModelTrace(conversation: string, request: ModelAttempt, active: boolean) {
  const [data, setData] = useState<ModelTraceDetail>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const id = request.hasTrace && request.requestId
  useEffect(() => {
    if (!active || !id || data) return
    let disposed = false
    setError('')
    void api<ModelTraceDetail>(
      'conversations/' + encodeURIComponent(conversation) + '/requests/' + encodeURIComponent(id),
    )
      .then((next) => {
        if (!disposed) setData(next)
      })
      .catch((e) => {
        if (!disposed) setError(message(e))
      })
    return () => {
      disposed = true
    }
  }, [active, id, conversation, retry, data])
  const status = !active ? null : error ? (
    <div role="alert">
      模型明细加载失败 · {error}
      <button onClick={() => setRetry((n) => n + 1)}>重新加载</button>
    </div>
  ) : id && !data ? (
    <small role="status">正在读取模型明细…</small>
  ) : null
  return { data, status }
}

function ToolLink({
  row,
  input,
  select,
  index,
  attempt,
}: {
  row: TraceEvent
  input: boolean
  select: Select
  index?: number | undefined
  attempt?: number | undefined
}) {
  const Icon = input ? ArrowDownLeft : ArrowUpRight
  const name = row.kind === 'command' ? turnTitle(row.entry?.title) : row.toolId || row.subject || row.title
  const target = row.toolId && row.subject && row.subject !== row.toolId ? turnTitle(row.subject) : ''
  const tab =
    row.kind === 'command' || row.command || row.events?.some((e) => e.type === 'tool.call')
      ? input
        ? '结果'
        : '参数'
      : undefined
  return (
    <button className="trace-tool-link" onClick={() => select(row, tab)}>
      <Icon />
      <span>
        {index != null && index + 1 + '. '}
        {input ? '工具返回' : '调用工具'} · {name}
        {target && ' · ' + target}
        {attempt && attempt > 1 ? ' · 第 ' + attempt + ' 次尝试' : ''}
      </span>
      <small>{row.status}</small>
      <ChevronRight />
    </button>
  )
}

function Output({
  row,
  output,
  delivered,
  tools,
  select,
}: {
  row: TraceEvent
  output: ModelTraceDetail['output']
  delivered: TraceEvent | undefined
  tools: TraceEvent[]
  select: Select
}) {
  const r = row.model!
  if (delivered?.message)
    return (
      <TextBlock
        label={r.action === 'ask' ? '向用户追问' : '发送给用户的回复'}
        text={delivered.message.text}
        kind="answer"
      />
    )
  if (tools.length) {
    const proposed = output?.kind === 'call' ? output.tools : undefined
    const changed = proposed && (proposed.length !== tools.length || proposed.some((id, i) => tools[i]?.toolId !== id))
    return (
      <>
        {changed && <small>模型请求 · {display(proposed.join('、'))}</small>}
        {tools.map((tool, i) => (
          <ToolLink key={tool.id} row={tool} index={tools.length > 1 ? i : undefined} input={false} select={select} />
        ))}
      </>
    )
  }
  if (output?.kind === 'intent') {
    const relation = { new: '新任务', continue: '延续任务', cancel: '取消任务' }[output.relation]
    return (
      <TextBlock
        label="意图识别"
        kind="answer"
        text={relation + '\n关键词 · ' + (output.keywords.join('、') || '无')}
      />
    )
  }
  if (output?.kind === 'selection')
    return (
      <TextBlock
        label="选读结果"
        kind="answer"
        text={output.indices.length ? '文件编号 · ' + output.indices.join('、') : '结束选读'}
      />
    )
  if (output?.kind === 'call')
    return <TextBlock label="请求调用" kind="answer" text={output.tools.join('、') + '\n未关联执行记录'} />
  if (row.state === 'running') return <small>等待模型返回…</small>
  if (row.state !== 'succeeded') return <small>没有可用输出 · {r.errorCode || row.status}</small>
  if (r.action === 'compact') return <small>已生成上下文摘要，摘要正文不在调用链路中展示。</small>
  return <small>没有可核对的输出记录</small>
}

function ReferencedMessages({
  history,
  expanded,
}: {
  history: { seq: number; item: TraceEvent | undefined }[]
  expanded: boolean
}) {
  const [open, setOpen] = useState(expanded)
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>引用消息 · {history.length} 条</summary>
      {open &&
        history.map(({ seq, item }) =>
          item?.message ? (
            <TextBlock key={seq} label={item.title + ' #' + seq} kind={item.kind} text={item.message.text} />
          ) : (
            <small key={seq}>消息 #{seq} 不可用</small>
          ),
        )}
    </details>
  )
}

export function ModelInteraction({
  conversation,
  row,
  tab,
  records,
  active,
  select,
}: {
  conversation: string
  row: TraceEvent
  tab: ModelTab
  records: ReadonlyMap<string, TraceEvent>
  active: boolean
  select: Select
}) {
  const request = row.model!
  const { data, status } = useModelTrace(conversation, request, active && tab !== '输入' && tab !== '计时')
  if (tab === '计时') return null
  const prefix = row.segment ? row.segment + ':' : ''
  const messages = (request.messageSeqs ?? []).map((seq) => ({
    seq,
    item: records.get(prefix + 'user:' + seq) ?? records.get(prefix + 'answer:' + seq),
  }))
  const current = messages.find(({ item }) => item?.kind === 'user' && item.turn === row.turn)
  const history = messages.filter((m) => m !== current)
  const tools = request.resultRefs ?? []
  const downstream = Array.from(records.values()).filter((event) => event.refs?.includes(row.id))
  const thought = data?.reasoning
  const overview = tab === '概览'
  return (
    <div className="trace-interaction">
      {(overview || tab === '输入') && (
        <>
          <h4>模型输入</h4>
          {!!history.length && <ReferencedMessages key={tab} history={history} expanded={tab === '输入'} />}
          {current?.item?.message && (
            <TextBlock label={'用户输入 #' + current.seq} text={current.item.message.text} kind="user" />
          )}
          {tools.map(({ callId, attempt }, i) => {
            const tool = records.get(prefix + 'tool:' + callId)
            const key = callId + ':' + attempt
            return tool ? (
              <ToolLink
                key={key}
                row={tool}
                index={tools.length > 1 ? i : undefined}
                attempt={attempt}
                input
                select={select}
              />
            ) : (
              <small key={key}>第 {i + 1} 条工具返回不可用</small>
            )
          })}
          {!tools.length && !messages.length && <small>未记录消息或工具引用</small>}
          {request.summaryRevision != null && <small>引用历史摘要 · 版本 {request.summaryRevision}</small>}
          {tab === '输入' && (
            <>
              {!!request.toolVersions?.length && (
                <details>
                  <summary>可用工具 · {request.toolVersions.length} 个</summary>
                  {request.toolVersions.map((tool) => (
                    <div key={tool}>{display(tool)}</div>
                  ))}
                </details>
              )}
              <small>按请求记录展示引用的消息和工具回执，省略系统提示、附加资料和文件正文。</small>
            </>
          )}
        </>
      )}
      {status}
      {(overview || tab === '思考') &&
        !status &&
        (thought ? (
          <>
            <TextBlock
              kind="reasoning"
              label={thought.kind === 'summary' ? '思考摘要' : '思考过程'}
              text={thought.text}
            />
            {thought.truncated && <small>思考内容较长，已截断。</small>}
          </>
        ) : (
          <small>{row.state === 'running' ? '请求结束后可查看思考记录' : '本次请求没有可展示的思考记录'}</small>
        ))}
      {(overview || tab === '输出') && (
        <>
          <h4>模型输出</h4>
          {(!status || downstream.length > 0) && (
            <Output
              row={row}
              output={data?.output}
              delivered={downstream.find((event) => event.kind === 'answer')}
              tools={downstream.filter((event) => event.kind === 'tool' || event.isTool)}
              select={select}
            />
          )}
        </>
      )}
    </div>
  )
}

export function CodexInteraction({ rows, tab, select }: { rows: TraceEvent[]; tab: ModelTab; select: Select }) {
  const entries = rows.filter((item) => {
    if (!item.entry || item.entry.agent) return false
    if (tab === '思考') return item.kind === 'reasoning'
    if (tab === '输入') return item.kind === 'user' || item.isTool
    if (tab === '输出') return item.kind === 'answer' || item.entry.kind === 'commentary' || item.isTool
    return item.message || item.isTool || item.entry.kind === 'commentary'
  })
  return (
    <div className="trace-interaction">
      <small>按 Codex 回合展示主线程交互。CLI 未提供逐次模型请求。</small>
      {entries.map((item) =>
        item.isTool ? (
          <ToolLink key={item.id} row={item} input={tab === '输入'} select={select} />
        ) : (
          <TextBlock key={item.id} label={item.title} text={item.message?.text ?? item.entry!.text} kind={item.kind} />
        ),
      )}
      {tab === '思考' && !entries.length && <small>本轮没有可展示的思考摘要</small>}
      {tab === '输出' && !entries.length && <small>本轮暂无输出</small>}
    </div>
  )
}
