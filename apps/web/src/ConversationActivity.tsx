import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { BrainCircuit, ListChecks, ShieldCheck, Wrench } from 'lucide-react'
import type { AuditItem, ChatSnapshot, ModelAttempt, TimelineEvent } from '@aria/contracts'
import { api, message } from './api'
import { setupMessage } from './Devices'
import { ModelSummary, reasons, choices, StepActivity } from './Progress'
import { ActivityPanel } from './ActivityPanel'
import { ToolDetails } from './ToolDetails'

const names: Record<string, string> = {
  'write.checked': '校验创建权限',
  'write.prepared': '等待确认',
  'write.confirmed': '用户已确认',
  'write.denied': '取消创建',
  'write.invalidated': '确认已作废',
  'write.dispatching': '已登记日程派发',
  'write.succeeded': '日程创建成功',
  'write.failed': '日程创建失败',
  'write.unknown': '结果待核对',
  'write.lookup': '查询原回执',
  'write.reconciled': '已核对结果',
  'write.duplicate': '已拦截重复或失效操作',
  'tool.allowed': '允许读取',
  'tool.denied': '拒绝调用',
  'tool.dispatched': '已派发',
  'tool.retry': '等待重试',
  'tool.succeeded': '读取成功',
  'tool.failed': '读取失败',
  'tool.cancelled': '已取消',
}

const filters = ['全部', '任务', '步骤', '模型', '工具', '授权'] as const
const icons = { 任务: ListChecks, 模型: BrainCircuit, 工具: Wrench, 授权: ShieldCheck }
type Entry = { key: string; kind: keyof typeof icons; time: string; content: ReactNode }
const taskStates = {
  running: '任务处理中',
  waiting_input: '等待补充',
  waiting_permission: '等待授权',
  waiting_device: '等待电脑上线',
  waiting_confirmation: '等待确认',
  reconciling: '回执待核对',
  completed: '任务已完成',
  failed: '任务失败',
  cancelled: '任务已取消',
}
const approvalNames: Record<string, string> = {
  'permission.requested': '申请权限',
  'permission.cancelled': '已取消申请',
  'permission.replayed': '重复提交，已沿用原审批结果',
  'permission.rejected': '审批已失效',
  'write.prepared': '等待确认写入',
  'write.confirmed': '用户已确认',
  'write.invalidated': '确认已作废',
}
const actions: Record<string, string> = {
  ask: '请求补充',
  finish: '生成回复',
  call: '请求调用工具',
  intent: '识别意图',
  compact: '生成摘要',
  selection: '选择文件',
}
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
function toolError(code: unknown) {
  if (code === 'TIMEOUT') return '工具调用超时 · TIMEOUT'
  if (code === 'RATE_LIMITED') return '工具服务请求受限 · RATE_LIMITED'
  if (code === 'UNAVAILABLE') return '工具暂时不可用 · UNAVAILABLE'
  return errorText(code)
}

function errorText(code: unknown) {
  if (!code || code === 'OK') return ''
  if (code === 'PERMISSION_REQUIRED') return '需要授权'
  if (code === 'FILE_SELECTION') return '等待选择文件'
  const label = setupMessage(code) ?? reasons[String(code)]
  return label ? label + ' · ' + code : String(code)
}

function AuditTrail({ records, callId }: { records: AuditItem[]; callId: string }) {
  return (
    <details className="audit-trail">
      <summary>审计记录 · {records.length} 条</summary>
      <p>调用编号 {callId}</p>
      {records
        .slice()
        .reverse()
        .map((a, i) => (
          <div key={records.length - i}>
            <strong>{names[a.event] ?? a.event}</strong> · {format.format(new Date(a.time))}
            <p>
              版本 {a.version} · 策略 {a.policyRevision}
              {a.attempt > 0 && ' · 第 ' + a.attempt + ' 次'} {toolError(a.code)}
            </p>
            {a.evidence && (
              <p>
                助手级授权{a.evidence.permissionsEnabled ? '开启' : '关闭'} · 修订 {a.evidence.revision}
                {a.evidence.confirmationRef && ' · 确认 ' + a.evidence.confirmationRef.slice(0, 12)}
                {a.evidence.receiptRef && ' · 回执摘要 ' + a.evidence.receiptRef.slice(0, 12)}
                {a.evidence.durationMs !== undefined && ' · ' + a.evidence.durationMs + ' ms'}
              </p>
            )}
          </div>
        ))}
    </details>
  )
}

function taskStep(e: TimelineEvent) {
  if (e.type === 'turn.started') return '开始处理'
  if (e.type === 'device.waiting') return '等待电脑上线'
  if (e.type === 'step.failed') return '步骤中断 · ' + errorText(e.data.reason)
  if (e.type === 'step.started' && e.data.phase === 'decision')
    return e.data.skill ? '加载技能 · ' + e.data.skill : '通用问答'
  if (e.type.startsWith('task.')) return taskStates[e.type.slice(5) as keyof typeof taskStates]
}

// 事件流和审计分别请求。新结果到达时，不能让前一次派发状态覆盖结果。
function toolStatus(last: TimelineEvent | undefined, latest: AuditItem | undefined) {
  switch (last?.type) {
    case 'permission.requested':
      return '等待授权'
    case 'permission.cancelled':
      return '已取消申请'
    case 'permission.decided':
      return last.data.choice === 'deny' ? '拒绝授权' : '已授权'
    case 'tool.denied':
      return '未派发'
    case 'tool.retry':
      return '等待重试'
    case 'tool.attempt':
      return '执行中'
    case 'write.prepared':
      return '等待确认'
    case 'write.confirmed':
      return '用户已确认'
    case 'write.reconciling':
      return '结果待核对'
    case 'tool.result':
      if (latest?.event === 'write.reconciled') return '已核对结果'
      if (latest?.event === 'tool.denied') return '拒绝调用'
      if (last.data.status === 'cancelled') return '已取消'
      if (last.data.toolId === 'calendar.create')
        return last.data.status === 'succeeded' ? '日程创建成功' : '日程创建失败'
      return last.data.status === 'succeeded' ? '读取成功' : '读取失败'
  }
  return latest ? (names[latest.event] ?? latest.event) : '等待执行'
}

function entriesFor(id: string, snapshot: ChatSnapshot, requests: ModelAttempt[], audit: AuditItem[]) {
  const entries: Entry[] = []
  const tasks = Map.groupBy(snapshot.events, (e) => e.taskId)
  const calls = new Map<string, TimelineEvent[]>()
  const records = Map.groupBy(audit, (a) => a.callId)
  for (const e of snapshot.events) {
    const callId = e.data.callId
    if (typeof callId === 'string' && /^(tool|write|permission)\./.test(e.type)) {
      if (!calls.has(callId)) calls.set(callId, [])
      calls.get(callId)!.push(e)
    }
    const approval =
      e.type === 'permission.decided'
        ? choices[String(e.data.choice)]
        : e.type === 'tool.denied' && e.data.code === 'PERMISSION_DENIED'
          ? '权限检查未通过'
          : approvalNames[e.type]
    if (approval) {
      const first = calls.get(String(callId))?.[0]
      entries.push({
        kind: '授权',
        key: 'approval' + e.seq,
        time: e.time,
        content: (
          <>
            <strong>{approval}</strong>
            {first && ' · ' + String(first.data.toolId)}
            {e.data.policyRevision !== undefined && <p>策略版本 {String(e.data.policyRevision)}</p>}
            {!!e.data.reason && <p>{errorText(e.data.reason)}</p>}
            {!!callId && <p>调用编号 {String(callId)}</p>}
          </>
        ),
      })
    }
    if (e.type === 'compact.completed' || e.type === 'compact.failed') {
      entries.push({
        kind: '模型',
        key: 'compact' + e.seq,
        time: e.time,
        content: (
          <strong>
            {e.type === 'compact.failed'
              ? '压缩失败 · ' + errorText(e.data.reason)
              : e.data.status === 'skipped'
                ? '暂无可压缩的历史'
                : '已压缩上下文 · ' + e.data.before + ' → ' + e.data.after + ' tokens'}
          </strong>
        ),
      })
    }
  }
  for (const [taskId, events] of tasks) {
    if (!taskId) continue
    const last = events.at(-1)!
    const outcome = events.findLast((e) => e.type.startsWith('task.'))
    const decision = events.findLast((e) => e.data.phase === 'decision')
    const state = taskId === snapshot.task?.taskId ? snapshot.task.status : outcome?.type.slice(5)
    const label = taskStates[state as keyof typeof taskStates] ?? '任务记录'
    const skill = decision?.data.skill ?? (decision?.data.mode === 'general' ? '通用问答' : null)
    entries.push({
      key: taskId,
      kind: '任务',
      time: last.time,
      content: (
        <>
          <strong>{label}</strong>
          {!!skill && ' · ' + String(skill)}
          {outcome && (state === 'failed' || state === 'waiting_input') && (
            <p>{errorText(outcome.data.reason ?? outcome.data.code)}</p>
          )}
          <details>
            <summary>任务过程</summary>
            <p>任务编号 {taskId}</p>
            {events.map((e) => {
              const step = taskStep(e)
              return (
                step && (
                  <p key={e.seq}>
                    {format.format(new Date(e.time))} · {step}
                  </p>
                )
              )
            })}
          </details>
        </>
      ),
    })
  }
  requests.forEach((r, i) => {
    entries.push({
      kind: '模型',
      key: 'model' + i,
      time: r.startedAt,
      content: (
        <>
          <ModelSummary request={r} />
          <p>
            第 {r.attempt} 次{r.durationMs !== null && ' · ' + r.durationMs + ' ms'}
            {r.action && ' · ' + (actions[r.action] ?? r.action)}
            {r.errorCode && ' · ' + errorText(r.errorCode)}
          </p>
        </>
      ),
    })
  })
  // 审计可能早于事件到达。每个调用只显示一次，并保留没有 tool.call 的拒绝记录。
  for (const callId of new Set([...calls.keys(), ...records.keys()])) {
    const events = calls.get(callId) ?? []
    const history = records.get(callId) ?? []
    const call = events.find((e) => e.type === 'tool.call')
    const denied = events.find((e) => e.type === 'tool.denied')
    const result = events.findLast((e) => e.type === 'tool.result')
    const latest = history.findLast((a) => a.event !== 'write.duplicate') ?? history.at(-1)
    const last = events.at(-1)
    const tool = String(call?.data.toolId ?? denied?.data.toolId ?? latest?.toolId)
    const code =
      denied?.data.reason ??
      denied?.data.code ??
      result?.data.code ??
      last?.data.reason ??
      (last?.type === 'permission.decided' ? null : latest?.code)
    const status = toolStatus(last, latest)
    entries.push({
      key: callId,
      kind: '工具',
      time: last?.time ?? latest!.time,
      content: (
        <>
          <strong>{status}</strong> · {tool}
          {!!result?.data.summary && result.data.summary !== code && <p>{String(result.data.summary)}</p>}
          {!!code && code !== 'OK' && <p>{toolError(code)}</p>}
          {denied && (
            <p>
              未发送查询参数 · 策略版本 {String(denied.data.policyRevision)}
              <br />
              检查编号 {callId}
            </p>
          )}
          {call && <ToolDetails conversationId={id} call={call} events={events} />}
          {history.length > 0 && <AuditTrail callId={callId} records={history} />}
        </>
      ),
    })
  }
  return entries.reverse().sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
}

export function ConversationActivity({
  id,
  title,
  snapshot,
  requests,
  offline,
  error,
  close,
}: {
  id: string
  title: string
  snapshot: ChatSnapshot | undefined
  requests: ModelAttempt[]
  offline: boolean
  error: string
  close: () => void
}) {
  const [audit, setAudit] = useState<AuditItem[]>()
  const [failure, setFailure] = useState('')
  const [retry, setRetry] = useState(0)
  const last = snapshot?.events.findLast((e) => /^(tool|write|permission)\./.test(e.type))?.seq
  useEffect(() => {
    if (!id || !last) return
    let disposed = false
    setFailure('')
    api<AuditItem[]>('conversations/' + encodeURIComponent(id) + '/audit')
      .then((rows) => {
        if (!disposed) setAudit(rows)
      })
      .catch((e) => {
        if (!disposed) setFailure(message(e))
      })
    return () => {
      disposed = true
    }
  }, [id, last, retry])
  const entries = useMemo(
    () => (snapshot ? entriesFor(id, snapshot, requests, audit ?? []) : []),
    [id, snapshot, requests, audit],
  )
  return (
    <ActivityPanel
      title={title}
      filters={filters}
      close={close}
      pending={!!(snapshot?.task?.permission || snapshot?.task?.write || snapshot?.task?.fileChoices)}
    >
      {(filter) => {
        const visible = entries.filter((e) => filter === '全部' || e.kind === filter)
        return (
          <>
            {offline && <p role="status">正在重连，活动可能有延迟。</p>}
            {failure && (
              <p role="alert">
                审计记录加载失败 · {failure}
                <button onClick={() => setRetry((n) => n + 1)}>重新加载</button>
              </p>
            )}
            {id && !snapshot ? (
              <p role="status">{error || '正在加载会话活动…'}</p>
            ) : filter === '步骤' ? (
              <StepActivity events={snapshot?.events ?? []} requests={requests} />
            ) : visible.length === 0 ? (
              <p className="activity-empty">{filter === '全部' ? '暂无会话活动' : '暂无' + filter + '记录'}</p>
            ) : (
              <ol>
                {visible.map(({ key, kind, time, content }) => {
                  const Icon = icons[kind]
                  return (
                    <li key={key}>
                      <div className="activity-meta">
                        <Icon />
                        {kind}
                        {time && <time dateTime={time}>{format.format(new Date(time))}</time>}
                      </div>
                      {content}
                    </li>
                  )
                })}
              </ol>
            )}
            {last && !audit && !failure && <p role="status">正在加载审计记录…</p>}
          </>
        )
      }}
    </ActivityPanel>
  )
}
