import type { AuditItem, TimelineEvent } from '@aria/contracts'
import type { TraceEvent, TraceState } from './types.js'

const actions = new Map(
  Object.entries({
    'files.search': '搜索',
    'reports.search': '搜索周报',
    'files.read': '读取',
    'reports.read': '读取周报',
    'files.list': '浏览目录',
    'files.count': '统计文件',
    'files.stat': '查询属性',
    'files.write': '写入',
    'calendar.free_busy': '查空档',
    'calendar.create': '创建日程',
    'clock.now': '世界时钟',
    'weather.query': '天气查询',
    'skill.reference': '读取技能参考资料',
  }),
)
const choices: Record<string, string> = { once: '仅本次', task: '本任务内', always: '持续允许', deny: '拒绝授权' }
type Outcome = [TraceState, string]
export function knownTool(id: string) {
  return actions.has(id)
}

function interval(start?: string, end?: string) {
  const a = Date.parse(start ?? ''),
    b = Date.parse(end ?? '')
  return { start: Number.isFinite(a) ? a : undefined, duration: b >= a ? b - a : undefined }
}

function approval(
  events: TimelineEvent[],
  write: boolean,
  callId: string,
  turn: string,
  toolId: string,
): TraceEvent | undefined {
  const group = events.filter((e) =>
    write
      ? ['write.prepared', 'write.confirmed', 'write.invalidated'].includes(e.type)
      : e.type.startsWith('permission.'),
  )
  const last = group.at(-1)
  if (!last) return
  const denied = last.data.choice === 'deny'
  const choice = choices[String(last.data.choice)]
  const [state, status]: Outcome =
    last.type === 'permission.decided'
      ? [denied ? 'denied' : 'succeeded', choice ?? '已授权']
      : last.type === 'permission.cancelled'
        ? ['cancelled', '已取消申请']
        : last.type === 'write.confirmed'
          ? ['succeeded', '用户已确认']
          : last.type === 'write.invalidated'
            ? ['cancelled', '确认已作废']
            : ['pending', write ? '等待确认写入' : '等待授权']
  const request = group.find((e) => e.type === (write ? 'write.prepared' : 'permission.requested'))
  return {
    id: (write ? 'confirmation:' : 'permission:') + callId,
    turn,
    kind: 'permission',
    state,
    status,
    title: write ? '确认写入' : '授权',
    subject: toolId,
    isTool: false,
    issue: state === 'denied' || state === 'cancelled',
    ...interval(request?.time, state !== 'pending' ? last.time : undefined),
    events: group,
    callId,
    toolId,
  }
}

function outcome(toolId: string, events: TimelineEvent[], audit: AuditItem[], retries: number): Outcome {
  const result = events.find((e) => e.type === 'tool.result')
  const final = audit.findLast((a) =>
    /^(tool\.(succeeded|failed|denied|cancelled)|write\.(succeeded|failed|denied|invalidated|reconciled))$/.test(
      a.event,
    ),
  )
  const last = events.at(-1)
  const latest = audit.findLast((a) => a.event !== 'write.duplicate')
  if (toolId.startsWith('shell.') && typeof result?.data.exitCode === 'number')
    return [
      result.data.exitCode === 0 ? 'succeeded' : 'failed',
      String(result.data.summary ?? '退出码 ' + result.data.exitCode),
    ]
  const calendar = toolId === 'calendar.create'
  if (result?.data.code === 'WRITE_UNCERTAIN' || (!result && final?.code === 'WRITE_UNCERTAIN'))
    return ['unknown', '写入待核对']
  if (
    result?.data.status === 'succeeded' ||
    (!result &&
      (final?.event.endsWith('.succeeded') ||
        (final?.event === 'write.reconciled' && ['RECEIPT', 'MANUAL_SUCCEEDED', 'OK'].includes(final.code))))
  ) {
    if (final?.event === 'write.reconciled' || events.some((e) => e.type === 'write.reconciled'))
      return ['succeeded', '已核对结果']
    if (retries) return ['succeeded', '重试成功']
    if (calendar) return ['succeeded', '日程创建成功']
    if (toolId === 'files.write') return ['succeeded', '写入成功']
    return ['succeeded', actions.has(toolId) ? '读取成功' : '调用成功']
  }
  if (
    events.some((e) => e.type === 'tool.denied') ||
    (final?.event === 'tool.denied' && !events.some((e) => e.type === 'tool.call'))
  )
    return ['denied', '未派发']
  if (
    events.some((e) => e.type === 'permission.decided' && e.data.choice === 'deny') ||
    final?.event.endsWith('.denied')
  )
    return ['denied', '拒绝调用']
  if (
    result?.data.status === 'cancelled' ||
    last?.type === 'permission.cancelled' ||
    last?.type === 'write.invalidated' ||
    final?.event === 'tool.cancelled' ||
    final?.event === 'write.invalidated'
  )
    return ['cancelled', '已取消']
  if (result || final) return ['failed', calendar ? '日程创建失败' : '调用失败']
  if (last?.type === 'write.reconciling' || latest?.event === 'write.unknown' || latest?.event === 'write.lookup')
    return ['unknown', '日程待核对']
  if (last?.type === 'permission.requested') return ['pending', toolId === 'files.write' ? '等待确认写入' : '等待授权']
  if (last?.type === 'write.prepared') return ['pending', '等待确认']
  if (last?.type === 'tool.retry' || (!last && latest?.event === 'tool.retry'))
    return ['retrying', '等待第 ' + (retries + 1) + ' 次尝试']
  if (
    last?.type === 'tool.attempt' ||
    last?.type === 'device.accepted' ||
    latest?.event === 'tool.dispatched' ||
    latest?.event === 'write.dispatching'
  )
    return ['running', '执行中']
  return ['running', '等待执行']
}

export function projectCall(
  callId: string,
  turn: string,
  events: TimelineEvent[],
  audit: AuditItem[],
  modelId?: string,
  path?: string,
): TraceEvent[] {
  audit.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  const first = events.find((e) => typeof e.data.toolId === 'string')
  const toolId = String(first?.data.toolId ?? audit[0]?.toolId ?? '')
  const permissions = [
    approval(events, false, callId, turn, toolId),
    approval(events, true, callId, turn, toolId),
  ].filter((p) => p !== undefined)
  const attempts = new Set<number>()
  for (const e of events)
    if (e.type === 'tool.retry' && typeof e.data.attempt === 'number') attempts.add(e.data.attempt)
  for (const a of audit) if (a.event === 'tool.retry') attempts.add(a.attempt)
  const retries = attempts.size
  const [state, status] = outcome(toolId, events, audit, retries)
  const result = events.find((e) => e.type === 'tool.result' || e.type === 'tool.denied')
  const preflight = result?.type === 'tool.denied' || (!first && audit.some((a) => a.event === 'tool.denied'))
  if (preflight && result?.data.code === 'PERMISSION_DENIED') {
    permissions.push({
      id: 'permission:' + callId,
      turn,
      kind: 'permission',
      state: 'denied',
      status: '权限检查未通过',
      title: '授权',
      subject: toolId,
      isTool: false,
      issue: true,
      ...interval(result.time),
      events: [result],
      callId,
      toolId,
    })
  }
  const dispatch =
    events.find((e) => e.type === 'tool.attempt')?.time ??
    audit.find((a) => ['tool.dispatched', 'write.dispatching'].includes(a.event))?.time
  const finish =
    result?.time ??
    audit.find((a) =>
      ['tool.succeeded', 'tool.failed', 'tool.cancelled', 'write.succeeded', 'write.failed'].includes(a.event),
    )?.time
  const code =
    result?.data.reason ??
    result?.data.code ??
    events.at(-1)?.data.code ??
    audit.findLast((a) => a.event !== 'write.duplicate')?.code
  const refs = permissions.map((p) => p.id)
  if (modelId) refs.unshift(modelId)
  const approved = permissions.findLast((p) => p.state === 'succeeded')?.events?.at(-1)
  const unconfirmed = events.some((e) => e.type === 'write.reconciling')
  const summary = result?.data.summary
  const row: TraceEvent = {
    id: 'tool:' + callId,
    turn,
    kind: 'tool',
    title: actions.get(toolId) ?? '调用工具',
    subject: path?.split('/').at(-1) || toolId,
    callId,
    toolId,
    state,
    status,
    isTool: !preflight,
    issue: ['failed', 'denied', 'cancelled', 'unknown'].includes(state) || retries > 0,
    ...interval(
      dispatch ?? approved?.time ?? first?.time ?? audit[0]?.time,
      dispatch && !unconfirmed ? finish : undefined,
    ),
    summary: actions.has(toolId) && typeof summary === 'string' && summary !== code ? summary : undefined,
    code: typeof code === 'string' && code !== 'OK' && state !== 'succeeded' ? code : undefined,
    events,
    audit,
    retries,
    refs,
  }
  return [...permissions, row]
}
