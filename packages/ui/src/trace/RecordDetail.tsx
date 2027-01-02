import type { AuditItem, ModelAttempt, TimelineEvent, CodexEntry } from '@aria/contracts'
import { setupMessage } from '../Devices'
import { reasons, choices, refusal, StepActivity } from '../Progress'
import { ToolDetails } from '../ToolDetails'
import { CommandReceipt } from '../chat/CommandReceipt'
import type { Transfer } from '../handoff/useHandoff'
import type { TraceEvent, TraceViewProps } from './types'

const transitions: Record<import('@aria/contracts').HandoffAudit['event'], string> = {
  pending: '已排队',
  departing: '开始交接',
  unknown: '交接待核对',
  ready: '接收方就绪，等待首发',
  retargeted: '已更换接收方',
  accepted: '首条消息已由本机接收',
  bound: '首发等待回执',
  sent: '首发已送达',
  deliveryUnknown: '首发待核对',
  failed: '交接失败',
  cancelled: '已取消',
  removed: '关联对话已删除',
}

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

const fileNames: Record<string, string> = {
  'write.checked': '校验写入权限',
  'write.denied': '已拒绝写入',
  'write.dispatching': '已登记文件写入',
  'write.succeeded': '文件写入成功',
  'write.failed': '文件写入失败',
  'tool.succeeded': '文件写入成功',
  'tool.failed': '文件写入失败',
  'tool.allowed': '允许写入',
}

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
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
function toolError(code: unknown, declined?: string) {
  if (code === 'PERMISSION_DENIED' && declined) return declined + ' · ' + code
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

function AuditTrail({
  records,
  callId,
  declined,
}: {
  records: AuditItem[]
  callId: string
  declined?: string | undefined
}) {
  return (
    <details className="audit-trail">
      <summary>审计记录 · {records.length} 条</summary>
      <p>调用编号 {callId}</p>
      {records
        .slice()
        .reverse()
        .map((a, i) => (
          <div key={records.length - i}>
            <strong>
              {(a.toolId === 'files.write' ? fileNames[a.event] : undefined) ?? names[a.event] ?? a.event}
            </strong>{' '}
            · {format.format(new Date(a.time))}
            <p>
              版本 {a.version} · 策略 {a.policyRevision}
              {a.attempt > 0 && ' · 第 ' + a.attempt + ' 次'} {toolError(a.code, declined)}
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

function taskStep(e: TimelineEvent, events: TimelineEvent[]) {
  if (e.type === 'task.waiting_input' && e.data.reason === 'STEP_LIMIT') return '已达步数上限 · ' + e.data.limit + ' 步'
  if (e.type === 'command.executed' && e.data.command === 'continue') return '继续执行'
  if (e.type === 'turn.started') return '开始处理'
  if (e.type === 'device.waiting') return '等待电脑上线'
  if (e.type === 'step.failed' && e.data.reason === 'PERMISSION_DENIED' && e.stepId)
    return refusal(events, e.stepId) ?? errorText(e.data.reason)
  if (e.type === 'step.failed') return '步骤中断 · ' + errorText(e.data.reason)
  if (e.type === 'step.started' && e.data.phase === 'decision')
    return e.data.skill ? '加载技能 · ' + e.data.skill : '通用问答'
  if (e.type.startsWith('task.')) return taskStates[e.type.slice(5) as keyof typeof taskStates]
}

type Tab = Parameters<TraceViewProps['renderDetail']>[1]

function CodexDetail({ entry, tab }: { entry: CodexEntry; tab: Tab }) {
  const diff = entry.kind === 'file' || entry.kind === 'diff'
  const command = entry.kind === 'command'
  return (
    <>
      {tab === '概览' && entry.agent && <p>执行者 · {entry.agent}</p>}
      {tab !== '结果' && command && (
        <>
          <h4>执行命令</h4>
          <pre className="tool-output">{entry.title}</pre>
        </>
      )}
      {tab !== '参数' && command && <h4>命令输出</h4>}
      {tab === '参数' ? null : entry.text ? (
        <pre className="tool-output">
          {diff
            ? entry.text.split('\n').map((line, i) => (
                <span key={i} className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}>
                  {line}
                  {'\n'}
                </span>
              ))
            : entry.text}
        </pre>
      ) : (
        <p>未记录可展示的结果</p>
      )}
    </>
  )
}

export function RecordDetail({
  id,
  record,
  tab,
  requests = [],
  transfer,
  inline = false,
}: {
  id: string
  record: TraceEvent
  tab: Tab
  requests?: ModelAttempt[]
  transfer?: Transfer
  inline?: boolean
}) {
  const { events = [], audit = [], entry, callId, toolId, kind, code } = record
  if (entry) return tab === '计时' ? null : <CodexDetail entry={entry} tab={tab} />
  if (kind === 'tool' && callId) {
    const declined = refusal(events)
    const denied = events.find((e) => e.type === 'tool.denied')
    const call = events.find((e) => e.type === 'tool.call')
    return (
      <>
        {tab === '概览' && (
          <>
            {record.summary && <p>{record.summary}</p>}
            {code && <p>{toolError(code, declined)}</p>}
            {denied && (
              <p>
                未发送查询参数 · 策略版本 {String(denied.data.policyRevision ?? '未记录')}
                <br />
                检查编号 {callId}
              </p>
            )}
          </>
        )}
        {inline && code && <p>{toolError(code, declined)}</p>}
        {call && toolId && (
          <ToolDetails
            key={callId}
            conversationId={id}
            callId={callId}
            toolId={toolId}
            events={events}
            tab={tab}
            inline={inline}
          />
        )}
        {tab === '概览' && audit.length > 0 && <AuditTrail declined={declined} callId={callId} records={audit} />}
      </>
    )
  }
  if (tab === '计时') return null
  if (kind === 'handoff') {
    const link = transfer?.links.find((s) => 'handoff:' + s.handoffId === record.id)
    const incoming = link === transfer?.incoming
    const direction = incoming ? 'from' : 'to'
    return (
      <>
        <p>{record.summary}</p>
        {!!record.handoffAudit?.length && (
          <ol aria-label="交接审计">
            {record.handoffAudit.map(({ revision, at, event, engine }) => (
              <li key={revision}>
                {new Date(at).toLocaleString('zh-CN')} · {engine === 'codex' ? 'Codex' : 'Aria 直连'} ·{' '}
                {transitions[event]}
              </li>
            ))}
          </ol>
        )}
        {transfer && !link?.inline && link?.status === 'departed' && !link.targetRemoved && link[direction] && (
          <button className="trace-jump" disabled={transfer.busy} onClick={() => void transfer.check(link, direction)}>
            {incoming ? '查看原对话' : '打开新对话'}
          </button>
        )}
        {transfer?.error && <p role="alert">无法打开关联对话，请返回对话核对。</p>}
      </>
    )
  }
  if (record.command)
    return (
      <section className="project-receipt">
        {(tab !== '结果' || inline) && (
          <>
            <h4>执行命令</h4>
            <pre>{record.command.command}</pre>
          </>
        )}
        {tab !== '参数' && (
          <>
            <h4>命令输出</h4>
            {!record.command.result || tab === '概览' || inline ? (
              <p>{record.command.result ?? record.status}</p>
            ) : (
              <CommandReceipt id={id} commandId={record.command.id} expanded trace />
            )}
          </>
        )}
        {record.command.stale && <p>文件已变更，请重新验证。</p>}
      </section>
    )
  if (kind === 'step' && record.isTool) return <p>{record.summary ?? record.status}</p>
  if (kind === 'step') return <StepActivity events={events} requests={requests} />
  if (kind === 'permission')
    return (
      <>
        {events.map((e) => (
          <div key={e.seq}>
            <strong>
              {e.type === 'permission.decided'
                ? choices[String(e.data.choice)]
                : (approvalNames[e.type] ?? record.status)}
            </strong>{' '}
            · {format.format(new Date(e.time))}
            {e.data.policyRevision !== undefined && <p>策略版本 {String(e.data.policyRevision)}</p>}
            {!!e.data.reason && <p>{errorText(e.data.reason)}</p>}
          </div>
        ))}
        {callId && <p>调用编号 {callId}</p>}
      </>
    )
  // task.waiting_input follows the failed step, sometimes with a turn.ended in between.
  const lastStep =
    kind === 'task' && code === 'PERMISSION_DENIED'
      ? events.findLast((e) => e.type.startsWith('step.') || e.type === 'turn.started')
      : undefined
  const declined =
    lastStep?.type === 'step.failed' && lastStep.stepId && lastStep.data.reason === code
      ? refusal(events, lastStep.stepId)
      : undefined
  return (
    <>
      {code && <p>{declined ?? errorText(code)}</p>}
      {kind === 'task' && (
        <>
          <h4>任务过程</h4>
          <p>任务编号 {events[0]?.taskId}</p>
          {events.map((e) => {
            const step = taskStep(e, events)
            return (
              step && (
                <p key={e.seq}>
                  {format.format(new Date(e.time))} · {step}
                </p>
              )
            )
          })}
        </>
      )}
      {(kind === 'switch' || kind === 'compact') && <p>{record.subject || record.status}</p>}
    </>
  )
}
