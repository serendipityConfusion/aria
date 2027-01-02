import { withHandoffs } from './handoff.js'
import { approvalTitle, display, turnTitle } from './display.js'
import type { CodexEntry, CodexSnapshot } from '@aria/contracts'
import { blockedPermission, inChat } from './codex-chat.js'
import type { TraceEvent, TraceKind, TraceState } from './types.js'

type Outcome = [TraceState, string]
const outcomes = new Map<string, Outcome>([
  ['inProgress', ['running', '执行中']],
  ['completed', ['succeeded', '完成']],
  ['failed', ['failed', '失败']],
  ['declined', ['denied', '已拒绝']],
  ['blocked', ['denied', '已阻止']],
  ['interrupted', ['interrupted', '已中断']],
  ['stopped', ['cancelled', '已停止']],
  ['已提交', ['succeeded', '已提交']],
  ['已允许', ['succeeded', '已允许']],
  ['pending', ['pending', '等待确认']],
])

function status(e: CodexEntry, snapshot: CodexSnapshot): Outcome {
  if (e.networkRetries) {
    if (e.status === 'retrying') return ['retrying', '正在重连']
    if (e.status === 'completed') return ['succeeded', '已恢复']
    if (e.status === 'failed') return ['failed', '连接失败']
    return ['interrupted', '已中断']
  }
  if (e.id.startsWith('aria:')) {
    if (e.id === 'aria:' + snapshot.devicePermission?.callId) return ['pending', '等待授权']
    if (e.id === 'aria:' + snapshot.calendar?.callId) {
      if (snapshot.calendar?.phase === 'reconciling') return ['unknown', '日程待核对']
      if (snapshot.calendar?.phase === 'prepared') return ['pending', '等待确认']
    }
    if (e.status === 'failed' && /未能核实|回执不可用|等待核对/.test(e.text)) return ['unknown', '结果待核对']
  }
  if (e.status && /^退出码 -?\d+$/.test(e.status)) return [e.status === '退出码 0' ? 'succeeded' : 'failed', e.status]
  if (e.status === 'inProgress' && ['interrupted', 'failed'].includes(snapshot.status)) return ['interrupted', '已中断']
  return outcomes.get(e.status ?? '') ?? ['info', '未记录']
}

function category(e: CodexEntry): TraceKind {
  if (e.networkRetries) return 'network'
  if (e.kind === 'user' || e.kind === 'answer' || e.kind === 'reasoning') return e.kind
  if (e.kind === 'plan' && e.title === '建议方案') return 'answer'
  if (e.kind === 'approval') return 'permission'
  if (e.kind === 'command' || e.kind === 'file') return e.kind
  if (e.kind === 'diff') return 'file'
  if (e.kind === 'notice' && /^(切换模型|模型切换)$/.test(e.title)) return 'switch'
  if (e.kind !== 'tool') return 'notice'
  if (e.title === '压缩上下文') return 'compact'
  if (['任务目标', '等待', '子任务', '代码审查'].includes(e.title)) return 'notice'
  return 'tool'
}

function displayEntry(e: CodexEntry): CodexEntry {
  const title = display(e.title)
  const allowed =
    e.kind !== 'tool' ||
    e.id.startsWith('aria:') ||
    e.title.startsWith('Hook · ') ||
    ['网络搜索', '查看图片', '生成图片', '任务目标', '代码审查'].includes(e.title)
  return {
    id: e.id,
    kind: e.kind,
    title,
    text: allowed ? display(e.text) : '',
    ...(e.status && { status: e.status }),
    ...(e.agent && { agent: display(e.agent) }),
  }
}

function projection(entry: CodexEntry, turn: string, snapshot: CodexSnapshot): TraceEvent {
  const kind = category(entry)
  const [state, label] = kind === 'switch' ? (['succeeded', '已切换'] as const) : status(entry, snapshot)
  const safe = displayEntry(entry)
  const blocked = blockedPermission(entry)
  const isTool = !blocked && (kind === 'tool' || kind === 'command' || entry.kind === 'file')
  let title = safe.title
  let subject = ''
  if (entry.networkRetries) subject = entry.networkRetries + ' 次'
  else if (kind === 'command') {
    title = '命令'
    subject = safe.title.split(/\s+/)[0] ?? ''
  } else if (entry.kind === 'file') {
    const name = /^(?:add|delete|update) ([^\n]+)/.exec(safe.text)?.[1]
    if (name) subject = name.split('/').at(-1) ?? ''
  } else if (kind === 'permission') title = approvalTitle(safe.agent, safe.title)
  else if (kind === 'switch') subject = safe.text
  else if (entry.id.startsWith('aria:') && state === 'succeeded') subject = safe.text.split(/[\n·]/)[0]?.trim() ?? ''
  const start = entry.startedAtMs
  const duration = entry.durationMs
  return {
    id: 'codex:' + entry.id,
    turn,
    kind,
    state,
    status: blocked ? '已阻止 · 未派发' : label,
    title: title || (kind === 'file' ? '修改文件' : '进度'),
    subject,
    isTool,
    ...(entry.networkRetries && { retries: entry.networkRetries }),
    issue: !!entry.networkRetries || ['unknown', 'failed', 'denied', 'interrupted', 'cancelled'].includes(state),
    start: start != null && Number.isSafeInteger(start) && start >= 0 ? start : undefined,
    duration: duration != null && Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined,
    toolId: kind === 'tool' ? title : undefined,
    entry: safe,
  }
}

export function projectCodex(snapshot: CodexSnapshot): TraceEvent[] {
  const users = new Map<string, string>()
  const models = new Map<string, string>()
  const rows = new Map<string, TraceEvent>()
  const approvals = new Map<string, Set<string>>()
  let current = ''
  function add(e: CodexEntry) {
    if (!e.agent && e.kind === 'user') {
      if (e.turnId && !users.has(e.turnId)) users.set(e.turnId, e.id)
      current = e.turnId ? users.get(e.turnId)! : e.id
      if (e.turnModel) models.set(current, display(e.turnModel))
      const t = e.timing
      const input = projection(e, current, snapshot)
      input.title = current === e.id ? '用户输入' : '补充输入'
      input.subject = turnTitle(input.entry!.text)
      input.message = { text: input.entry!.text, ...(e.turnModel && { model: display(e.turnModel) }) }
      if (!e.status) {
        input.state = 'succeeded'
        input.status = '已发送'
      }
      if (t && Number.isSafeInteger(t.submitted) && t.submitted >= 0) input.start = t.submitted
      rows.set(e.id, input)
      // Native Codex reports the model at turn start, not an individual
      // request log. Keep the turn separate from per-request counts and time.
      if (e.turnModel && current === e.id && e.turnId) {
        const key = 'model:' + e.id
        rows.set(key, {
          id: 'codex:' + key,
          turn: current,
          kind: 'native',
          title: 'Codex 回合',
          subject: display(e.turnModel),
          state: 'info',
          status: '本轮交互',
          isTool: false,
          issue: false,
        })
      }
      if (t && Number.isSafeInteger(t.submitted) && t.submitted >= 0 && Array.isArray(t.output)) {
        const live =
          !t.outcome && snapshot.runId === e.id && ['starting', 'running', 'stopping'].includes(snapshot.status)
        const [state, label]: Outcome = live
          ? ['running', '进行中']
          : t.outcome === 'completed'
            ? ['succeeded', '已完成']
            : t.outcome === 'failed'
              ? ['failed', '未完成']
              : ['interrupted', '已中断']
        const key = 'turn:' + e.id
        rows.set(key, {
          id: 'codex:' + key,
          turn: current,
          kind: 'task',
          title: '本轮耗时',
          subject: '',
          state,
          status: label,
          start: t.submitted,
          duration:
            t.ended != null && Number.isSafeInteger(t.ended) && t.ended >= t.submitted
              ? t.ended - t.submitted
              : undefined,
          turnTiming: t,
          isTool: false,
          issue: state === 'failed' || state === 'interrupted',
        })
      }
      return
    }
    if (inChat(e) && category(e) !== 'switch' && category(e) !== 'answer') return
    // Unattributed entries at the beginning of a truncated snapshot must not
    // be attached to the next user message. Legacy entries retain list order.
    const turn = e.turnId && !e.agent ? (users.get(e.turnId) ?? '') : current
    const row = projection(e, turn, snapshot)
    if (row.kind === 'answer' || row.kind === 'reasoning') {
      const model = !e.agent && models.get(turn)
      row.title = row.kind === 'reasoning' ? '思考摘要' : e.kind === 'plan' ? '建议方案' : '助手回复'
      row.message = { text: row.entry!.text, ...(model && { model }) }
      row.subject = turnTitle(row.message.text)
    }
    const old = rows.get(e.id)
    if (
      old &&
      old.state !== 'running' &&
      old.state !== 'pending' &&
      (row.state === 'running' || row.state === 'pending')
    )
      return
    if (old) row.turn = old.turn
    rows.set(e.id, row)
    if (e.kind === 'approval' && e.toolEntryId) {
      const refs = approvals.get(e.toolEntryId) ?? new Set<string>()
      refs.add(e.id)
      approvals.set(e.toolEntryId, refs)
    }
  }
  for (const e of snapshot.entries) add(e)
  for (const { key, title, agent, turnId, toolEntryId, startedAtMs } of snapshot.approvals) {
    add({
      id: key,
      title,
      text: '',
      kind: 'approval',
      status: 'pending',
      ...(agent && { agent }),
      ...(turnId && { turnId }),
      ...(toolEntryId && { toolEntryId }),
      ...(startedAtMs != null && { startedAtMs }),
    })
  }
  for (const [id, refs] of approvals) {
    const row = rows.get(id)
    if (!row) continue
    const linked = Array.from(refs, (key) => rows.get(key)!)
    row.refs = linked.map((r) => r.id)
    if (row.state === 'running' && linked.some((r) => r.state === 'pending')) {
      row.state = 'pending'
      row.status = '等待确认'
    }
  }
  return withHandoffs([...rows.values()], snapshot.handoffs, 'codex', snapshot.id)
}
