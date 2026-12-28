import type { AuditItem, ChatSnapshot, ModelAttempt, TimelineEvent } from '@aria/contracts'
import { withHandoffs } from './handoff.js'
import { display } from './display.js'
import { withoutAutomaticSkips } from '../compaction.js'
import { projectCall, knownTool } from './project-call.js'
import type { TraceEvent, TraceState } from './types.js'

export { projectHandoff } from './handoff.js'
export { projectCodex } from './project-codex.js'

const taskStates: Record<string, [TraceState, string]> = {
  running: ['running', '任务处理中'],
  waiting_input: ['waiting', '等待补充'],
  waiting_permission: ['pending', '等待授权'],
  waiting_device: ['waiting', '等待电脑上线'],
  waiting_confirmation: ['pending', '等待确认'],
  reconciling: ['unknown', '回执待核对'],
  completed: ['succeeded', '任务已完成'],
  failed: ['failed', '任务失败'],
  cancelled: ['cancelled', '任务已取消'],
}
const modelStates: Record<string, [TraceState, string]> = {
  sent: ['running', '处理中'],
  succeeded: ['succeeded', '完成'],
  failed: ['failed', '失败'],
  cancelled: ['cancelled', '已取消'],
  interrupted: ['interrupted', '中断'],
}
const phases: Record<string, string> = {
  selection: '选择文件',
  file_selection: '自动选读',
  decision: '决策',
  intent: '识别意图',
}
const purposes: Record<string, string> = {
  selection: '文件选择模型',
  compact: '压缩模型',
  intent: '意图模型',
  decision: '决策模型',
}

function started(time?: string) {
  const ms = time ? Date.parse(time) : NaN
  return Number.isFinite(ms) ? ms : undefined
}

function record(
  kind: TraceEvent['kind'],
  key: string | number,
  turn: string,
  events: TimelineEvent[],
  title: string,
  [state, status]: [TraceState, string],
): TraceEvent {
  return {
    id: kind + ':' + key,
    turn,
    kind,
    state,
    status,
    title,
    events,
    subject: '',
    isTool: false,
    issue: ['failed', 'cancelled', 'denied', 'unknown', 'interrupted'].includes(state),
    start: started(events[0]?.time),
  }
}

function stepRecord(id: string, turn: string, events: TimelineEvent[]) {
  const first = events.find((e) => e.data.phase === 'decision') ?? events[0]!
  const last = events.at(-1)!
  const phase = String(first.data.phase)
  const state: [TraceState, string] =
    last.type === 'step.failed'
      ? ['failed', '步骤中断']
      : last.type === 'step.completed'
        ? ['succeeded', '完成']
        : last.type === 'device.waiting'
          ? ['waiting', '等待电脑上线']
          : last.type === 'permission.requested' || last.type === 'write.prepared'
            ? ['pending', '等待确认']
            : ['running', '处理中']
  const row = record('step', id, turn, events, phases[phase] ?? '步骤', state)
  if (phase === 'file_selection' && typeof last.data.count === 'number') row.subject = last.data.count + ' 份文件'
  if (typeof first.data.skill === 'string') row.subject = first.data.skill
  if (typeof last.data.reason === 'string') row.code = last.data.reason
  return row
}

// Keep the same safe fields for step, task, and tool details. Unknown plugin
// events cannot inject arguments, arbitrary result objects, or extra content.
const displayFields = new Set([
  'action',
  'after',
  'attempt',
  'before',
  'callId',
  'candidates',
  'choice',
  'code',
  'count',
  'delayMs',
  'fromModel',
  'fromProvider',
  'manual',
  'messageSeq',
  'mode',
  'phase',
  'policyRevision',
  'read',
  'reason',
  'relation',
  'role',
  'skill',
  'skillId',
  'status',
  'target',
  'through',
  'toModel',
  'toProvider',
  'toolId',
  'version',
])
function publicEvent(event: TimelineEvent): TimelineEvent {
  const data: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event.data)) {
    if (
      (displayFields.has(key) || (key === 'summary' && knownTool(String(event.data.toolId)))) &&
      ['string', 'number', 'boolean'].includes(typeof value)
    )
      data[key] = typeof value === 'string' ? display(value) : value
  }
  if (event.type === 'command.executed' && event.data.command === 'continue') data.command = 'continue'
  if (event.type === 'task.waiting_input' && event.data.reason === 'STEP_LIMIT' && typeof event.data.limit === 'number')
    data.limit = event.data.limit
  return { ...event, data }
}

// Each snapshot is projected in isolation. Sequence numbers establish order, never a model → tool edge.
export function projectDirect(
  snapshot: ChatSnapshot,
  requests: ModelAttempt[] = [],
  audit: AuditItem[] = [],
  conversationId?: string,
): TraceEvent[] {
  const rows: TraceEvent[] = []
  const users = new Set(snapshot.messages.filter((m) => m.role === 'user').map((m) => m.seq))
  const events = withoutAutomaticSkips(
    Array.from(new Map(snapshot.events.map((e) => [e.seq, publicEvent(e)])).values()).sort((a, b) => a.seq - b.seq),
  )
  const current = new Map<string, string>()
  const stepTurns = new Map<string, string>()
  const steps = Map.groupBy(events, (e) => e.stepId)
  const turns = new Map<number, string>()
  const calls = new Map<string, TimelineEvent[]>()
  let compact: TimelineEvent | undefined
  for (const e of events) {
    const { type, taskId, stepId, data } = e
    if (type === 'turn.started' && taskId) {
      const seq = data.through
      current.set(taskId, typeof seq === 'number' && users.has(seq) ? String(seq) : '')
    }
    const turn = (stepId && stepTurns.get(stepId)) || (taskId && current.get(taskId)) || ''
    turns.set(e.seq, turn)
    if (stepId && !stepTurns.has(stepId)) stepTurns.set(stepId, turn)
    // Reassigning a task after intent selection retains the same explicit step ID.
    if (taskId && stepId && turn && !current.has(taskId)) current.set(taskId, turn)
    if ((/^(tool|permission|write)\./.test(type) || type === 'device.accepted') && typeof data.callId === 'string') {
      const group = calls.get(data.callId) ?? []
      group.push(e)
      calls.set(data.callId, group)
    } else if (type === 'permission.rejected' || type === 'permission.replayed') {
      rows.push(
        record(
          'permission',
          e.seq,
          turn,
          [e],
          '授权',
          type === 'permission.rejected' ? ['denied', '审批已失效'] : ['info', '重复提交，已沿用原审批结果'],
        ),
      )
    } else if (type === 'model.changed') {
      const row = record('switch', e.seq, turn, [e], '切换模型', ['succeeded', '已切换'])
      const destination = (provider: unknown, model: unknown) =>
        [provider, model].filter((value) => typeof value === 'string').join(' · ') || '未记录'
      row.subject = destination(data.fromProvider, data.fromModel) + ' → ' + destination(data.toProvider, data.toModel)
      rows.push(row)
    } else if (type === 'compact.started') compact = e
    else if (type === 'compact.failed' || type === 'compact.completed') {
      const row = record(
        'compact',
        compact?.seq ?? e.seq,
        turn,
        compact ? [compact, e] : [e],
        '上下文',
        type === 'compact.failed'
          ? ['failed', '压缩失败']
          : data.status === 'skipped'
            ? ['info', '暂无可压缩的历史']
            : ['succeeded', '已压缩上下文'],
      )
      if (typeof data.before === 'number' && typeof data.after === 'number')
        row.subject = data.before + ' → ' + data.after + ' tokens'
      if (typeof data.reason === 'string') row.code = data.reason
      rows.push(row)
      compact = undefined
    }
  }
  if (compact)
    rows.push(
      record('compact', compact.seq, turns.get(compact.seq) ?? '', [compact], '上下文', ['running', '正在压缩']),
    )
  for (const [id, group] of Map.groupBy(events, (e) => e.taskId)) {
    if (!id) continue
    const last = group.findLast((e) => e.type.startsWith('task.'))
    const key = snapshot.task?.taskId === id ? snapshot.task.status : last?.type.slice(5)
    const turn = group.find((e) => e.type === 'turn.started') ?? group[0]!
    const row = record(
      'task',
      id,
      turns.get(turn.seq) ?? '',
      group,
      '任务',
      taskStates[key ?? ''] ?? ['info', '任务记录'],
    )
    const reason = last?.data.reason ?? last?.data.code
    const budget = snapshot.task?.taskId === id ? snapshot.task.stepBudget : undefined
    if (budget) row.subject = budget.used + ' / ' + budget.limit + ' 步'
    if (budget?.continueId) row.status = '已达步数上限'
    if (typeof reason === 'string' && !(reason === 'STEP_LIMIT' && key !== 'failed')) row.code = reason
    rows.push(row)
  }
  // A completed agent step only says that the command returned, not that it passed.
  const project = snapshot.project
  const byStep = new Map<string, string | undefined>()
  for (const { type, stepId, data } of snapshot.events) {
    if (type === 'step.started' && stepId && data.phase === 'project.shell')
      byStep.set(stepId, typeof data.commandId === 'string' ? data.commandId : undefined)
  }
  const commands = [project?.lastCheck, project?.failedCheck, ...(project?.commands ?? [])]
  for (const [id, group] of steps) {
    if (!id) continue
    const row = stepRecord(id, stepTurns.get(id) ?? '', group)
    const commandId = byStep.get(id)
    if (byStep.has(id)) {
      const cmd = commandId ? commands.find((c) => c?.id === commandId) : undefined
      row.title = '项目命令'
      row.state = !cmd ? 'info' : cmd.state === 'stopped' ? 'interrupted' : cmd.state
      row.status = !cmd ? '未关联回执' : (cmd.result ?? '等待回执') + (cmd.stale ? ' · 变更前' : '')
      row.issue = !['succeeded', 'pending'].includes(row.state)
      if (cmd) row.command = { ...cmd, command: display(cmd.command) }
    }
    rows.push(row)
  }

  const receipts = new Map(snapshot.fileReceipts?.map((r) => [r.callId, r]))
  const auditGroups = Map.groupBy(audit, (a) => a.callId)
  const models = new Map<string, TraceEvent>()
  for (const r of requests) {
    // Older request snapshots have no request ID. A step + purpose + attempt identifies one request.
    const key = r.requestId ?? [r.stepId ?? r.startedAt, r.purpose, r.attempt].join(':')
    const state = modelStates[r.status] ?? ['info', '未记录']
    const turn = (r.stepId && stepTurns.get(r.stepId)) ?? ''
    const row = record(
      'model',
      key,
      turn,
      [],
      r.purpose === 'selection' && r.destination === 'local' ? '本地演示选读' : (purposes[r.purpose] ?? '决策模型'),
      state,
    )
    const previous = models.get(key)
    if (previous && previous.state !== 'running' && state[0] === 'running') continue
    row.model = {
      ...r,
      model: display(r.model),
      destination: display(r.destination),
      profileId: display(r.profileId),
      errorCode: r.errorCode && display(r.errorCode),
    }
    row.subject = row.model.model
    row.code = row.model.errorCode ?? undefined
    row.start = started(r.startedAt)
    row.duration = r.durationMs != null && Number.isFinite(r.durationMs) && r.durationMs >= 0 ? r.durationMs : undefined
    row.refs = [
      ...new Set(
        (r.resultRefs ?? [])
          .filter((ref) => calls.has(ref.callId) || auditGroups.has(ref.callId))
          .map((ref) => 'tool:' + ref.callId),
      ),
    ]
    models.set(key, row)
  }
  rows.push(...models.values())
  const initiators = Map.groupBy(
    [...models.values()].filter((e) => e.model?.action === 'call' && e.state === 'succeeded'),
    (e) => e.model!.stepId,
  )
  for (const callId of new Set([...calls.keys(), ...auditGroups.keys()])) {
    const group = calls.get(callId) ?? []
    const history = auditGroups.get(callId) ?? []
    const first = group[0]
    const stepId = group.find((e) => e.type === 'tool.call')?.stepId
    const parents = stepId ? initiators.get(stepId) : undefined
    const turn = first ? turns.get(first.seq) : undefined
    const permission = snapshot.task?.permission
    const receipt = receipts.get(callId)
    const path = permission?.callId === callId ? permission.relativePath : receipt?.name
    const projected = projectCall(
      callId,
      turn ?? '',
      group,
      history,
      parents?.length === 1 ? parents[0]?.id : undefined,
      path && display(path),
    )
    const tool = projected.find((e) => e.isTool)
    if (receipt && tool?.state === 'succeeded') tool.summary = receipt.bytes + ' 字节'
    if (stepId && steps.get(stepId)?.at(-1)?.type === 'device.waiting') {
      if (tool?.state === 'running') {
        tool.state = 'waiting'
        tool.status = '等待电脑上线'
      }
    }
    rows.push(...projected)
  }
  rows.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity))
  return withHandoffs(rows, snapshot.handoffs, 'direct', conversationId)
}
