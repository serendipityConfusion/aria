import type { HandoffEnd, HandoffStatus } from '@aria/contracts'
import type { TraceEvent, TraceState } from './types.js'

const states: Record<HandoffStatus['status'], [TraceState, string]> = {
  pending: ['pending', '等待当前任务结束'],
  departing: ['running', '交接中'],
  departed: ['succeeded', '交接完成'],
  failed: ['failed', '交接失败'],
  cancelled: ['cancelled', '已取消'],
}

// 只投影本次交接的元数据。会话标识、草稿、摘要与原始错误不进入链路。
export function projectHandoff(s: HandoffStatus, incoming = false): TraceEvent {
  const unknown = s.code === 'RESULT_UNKNOWN' || s.delivery === 'unknown'
  const [state, status] = unknown
    ? (['unknown', s.delivery === 'unknown' ? '首发待核对' : '结果待核对'] as const)
    : s.delivery === 'bound'
      ? (['running', '首发等待回执'] as const)
      : s.status === 'departed' && (s.awaitingMessage || s.delivery === 'ready')
        ? (['waiting', '等待首发'] as const)
        : s.delivery === 'sent'
          ? (['succeeded', '首发已送达'] as const)
          : states[s.status]
  const peer = incoming ? s.from : s.targetRemoved ? undefined : s.to
  const engine = peer?.engine === 'codex' ? 'Codex' : peer?.engine === 'direct' ? 'Aria 直连' : ''
  return {
    id: 'handoff:' + s.handoffId,
    kind: 'handoff',
    ...(s.audit && {
      handoffAudit: s.audit.map(({ at, revision, engine, event }) => ({ at, revision, engine, event })),
    }),
    turn: '',
    title: incoming ? '接手对话' : '交接对话',
    subject: engine ? (incoming ? '来自 ' : '转交给 ') + engine : s.status === 'departed' ? '关联对话不可用' : '',
    summary: '摘要 ' + s.contextChars + ' 字 · ' + (s.truncated ? '已截断' : '未截断'),
    start: s.createdAt,
    isTool: false,
    issue: state === 'unknown' || state === 'failed' || state === 'cancelled',
    state,
    status: s.targetRemoved ? '目标已删除' : status,
    code: unknown ? 'RESULT_UNKNOWN' : undefined,
  }
}

// 交接在轮次之外发生。保留旧快照的原始顺序，避免用更新或删除时间推算执行耗时。
export function withHandoffs(
  rows: TraceEvent[],
  links: HandoffStatus[] | undefined,
  engine: HandoffEnd['engine'],
  id?: string,
) {
  if (!links?.length) return rows
  const latest = new Map<string, HandoffStatus>()
  for (const link of links) {
    const current = latest.get(link.handoffId)
    if (!current || link.updatedAt >= current.updatedAt) latest.set(link.handoffId, link)
  }
  const matches = (end?: HandoffEnd) => end?.engine === engine && (id === undefined || end.conversationId === id)
  const incoming: TraceEvent[] = []
  const outgoing: TraceEvent[] = []
  for (const link of [...latest.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (matches(link.from)) outgoing.push(projectHandoff(link))
    else if (matches(link.to) && link.status === 'departed' && !link.targetRemoved)
      incoming.push(projectHandoff(link, true))
  }
  return [...incoming, ...rows, ...outgoing]
}
