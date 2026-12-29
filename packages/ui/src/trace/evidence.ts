import { checkKind } from '@aria/contracts/steps'
import type { ChatSnapshot, CodexSnapshot, ProjectCommand } from '@aria/contracts'
import { display } from './display.js'
import type { TraceEvent } from './types.js'

type Operation = 'file' | 'calendar' | 'handoff' | 'test' | 'build' | 'check' | 'command'
export type Evidence = {
  operation: Operation
  target: string
  row: TraceEvent
  stale?: boolean
  undone?: boolean
  command?: ProjectCommand
}

const claims: Record<Operation, RegExp> = {
  file: /(?:已(?:经)?(?:成功)?(?:写入|保存到|(?:保存|修改|更新|新建|创建)了?(?=.{0,64}(?:文件|代码|[.][a-zA-Z]+\b)))|(?:文件|写入|保存|修改)(?:已)?成功|file (?:saved|written|updated))/i,
  calendar:
    /(?:已(?:经)?(?:成功)?(?:创建|安排|添加).{0,16}(?:日程|会议|日历)|(?:日程|会议)(?:已(?:经)?)?(?:成功创建|创建成功|已创建|已安排)|event created)/i,
  handoff: /(?:交接(?:已)?(?:成功|完成)|已(?:经)?(?:完成交接|交接给|转交给))/,
  test: /(?:测试|tests?)\s*(?:已|均|都|全部|全都|全部都|已全部|已成功|all ){0,3}\s*(?:通过|成功|passed|pass\b)|已通过(?:全部|所有)?测试/i,
  build: /(?:构建|编译|build)\s*(?:已|均|都)?\s*(?:通过|成功|passed|succeeded)|已通过构建/i,
  check: /(?:检查|验证|lint|typecheck)\s*(?:已|全部|均)?\s*(?:通过|成功|passed)/i,
  command: /命令(?:已)?(?:执行成功|成功执行)/,
}

function operation(row: TraceEvent): Operation | undefined {
  if (row.entry?.agent) return
  if (row.kind === 'tool' && row.toolId === 'files.write') return 'file'
  if (row.kind === 'tool' && row.toolId === 'calendar.create') return 'calendar'
  if (!row.entry) return
  if (row.entry.kind === 'file') return 'file'
  if (row.entry.id.startsWith('aria:')) {
    if (row.title === '写入文件') return 'file'
    if (row.title === '创建日程') return 'calendar'
  }
  if (row.kind === 'command') return checkKind(row.entry.title) ?? 'command'
}

// Only compare an answer to its own turn. Never infer an operation from assistant text.
export function evidence(snapshot: ChatSnapshot | CodexSnapshot, rows: TraceEvent[]) {
  const direct = 'messages' in snapshot
  const user = direct ? snapshot.messages.findLast((m) => m.role === 'user') : undefined
  const last = !direct ? snapshot.entries.findLast((e) => !e.agent && e.kind === 'user') : undefined
  const turn = user ? String(user.seq) : last?.id
  const answer = direct
    ? user && snapshot.messages.findLast((m) => m.role === 'assistant' && m.seq > user.seq)?.content
    : last &&
      snapshot.entries
        .slice(snapshot.entries.lastIndexOf(last) + 1)
        .findLast((e) => e.kind === 'answer' && !e.agent && (!e.turnId || !last.turnId || e.turnId === last.turnId))
        ?.text
  const items: Evidence[] = []
  const handoff = rows.findLast((r) => r.kind === 'handoff')
  const project = direct ? snapshot.project : undefined
  const writes = new Map(project?.changes.filter((c) => c.callId).map((c) => [c.callId, c.name]))
  const task =
    direct && user
      ? snapshot.events.findLast(
          (e) => e.type === 'message.created' && e.data.role === 'assistant' && Number(e.data.messageSeq) > user.seq,
        )?.taskId
      : undefined
  const started = user ? Date.parse(user.time) : last?.timing?.submitted
  for (const row of rows) {
    if (row.kind === 'handoff') {
      // Completed transfers from before this user message belong to history.
      if (
        started &&
        row.start &&
        row.start < started &&
        !['waiting', 'running', 'unknown', 'pending'].includes(row.state)
      )
        continue
      if (row === handoff && (!turn || row.title === '交接对话' || row.state !== 'succeeded'))
        items.push({ operation: 'handoff', target: row.subject, row })
      continue
    }
    if (!turn || row.turn !== turn) continue
    if (task && row.events?.length && !row.events.some((e) => e.taskId === task)) continue
    if (row.kind === 'step') {
      const command = row.command
      if (command)
        items.push({
          operation: command.check ?? 'command',
          target: command.command,
          command,
          row,
          stale: command.stale,
        })
      continue
    }
    const op = operation(row)
    if (!op) continue
    const path = op === 'file' && row.callId ? writes.get(row.callId) : undefined
    const target = path
      ? display(path)
      : row.kind === 'command'
        ? row.entry!.title
        : row.subject === row.toolId
          ? ''
          : row.subject
    if (!direct && op === 'file' && row.state === 'succeeded')
      for (const item of items) if (['build', 'test', 'check'].includes(item.operation)) item.stale = true
    items.push({ operation: op, target, row, undone: !!row.callId && !!project?.undoneCalls?.includes(row.callId) })
  }
  if (direct) items.sort((a, b) => (a.row.events?.[0]?.seq ?? Infinity) - (b.row.events?.[0]?.seq ?? Infinity))
  return { items, answer: answer ?? '' }
}

export const labels: Record<Operation, string> = {
  file: '文件写入',
  calendar: '创建日程',
  handoff: '交接',
  test: '测试',
  build: '构建',
  check: '检查',
  command: '命令',
}

// A conservative hint, never a success verdict. Exclude quoted examples, plans and negations.
export function discrepancies(answer: string, items: Evidence[], undone = false) {
  const warnings = new Set<string>()
  const latest = new Map<Operation, Map<string, Evidence>>()
  for (const item of items) {
    if (item.operation === 'handoff' && item.row.title !== '交接对话') continue
    const group = latest.get(item.operation) ?? new Map<string, Evidence>()
    group.set(item.target || item.row.id, item)
    latest.set(item.operation, group)
  }
  for (const part of answer
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\*\*/g, '')
    .replace(/`([^`\n]{1,1000})`/g, '$1')
    .split(/[。！？；，,;\n]/)) {
    if (
      /^\s*>|如果|假如|是否|确保|预计|计划|需要|等待|未确认|未必|尚未|并未|没有|无法|并非|未能|未通过|不代表|不确定|不表示|不能证明|未声称|\b(?:if|not|should|would)\b/i.test(
        part,
      )
    )
      continue
    for (const op of Object.keys(claims) as Operation[]) {
      const claim = claims[op].exec(part)
      if (!claim) continue
      const verification = op === 'test' || op === 'build' || op === 'check'
      const before = part.slice(0, claim.index).trimEnd()
      if (verification) {
        const after = part.slice(claim.index + claim[0].length)
        if (
          /(?:若|只有|只要|预期|假设|为了|以便|才能|不能保证|能否|将会|将使|如何让|有望|必须|应当|理论上|静态推断|目标是|方可)/.test(
            before,
          ) ||
          /^\s*(?:后|时|才|则|的话|为例|与否|意味着|表示|说明|取决于|的?(?:条件|标准|前提|要求|判定|逻辑|含义|关键)|即可|就会)/.test(
            after,
          )
        )
          continue
      }
      // “验证通过” can summarize tests or builds. Named checks still need their own receipt.
      const generic =
        op === 'check' &&
        /^(?:检查|验证)/.test(claim[0]) &&
        !/(?:类型|静态|语法|格式|安全|代码|依赖|单独|额外|lint|typecheck|tsc)/i.test(part)
      const kinds: Operation[] = !generic
        ? [op]
        : /测试$/.test(before)
          ? ['test']
          : /(?:构建|编译)$/.test(before)
            ? ['build']
            : ['test', 'build', 'check']
      const candidates = kinds.flatMap((kind) => [...(latest.get(kind)?.values() ?? [])])
      const names =
        op === 'file'
          ? part
              .replace(/(?:已(?:经)?(?:成功)?(?:写入|创建|新建|修改|保存到?|更新)了?(?:文件(?=\s))?)/g, ' ')
              .match(/[\p{L}\p{N}_./-]{1,256}\.[a-zA-Z0-9]{1,16}\b/gu)
          : null
      const command = verification
        ? [
            ...part.matchAll(/\b(?:npm|pnpm|yarn|bun|make|go|cargo) (?:run )?(?:test|build|lint|typecheck|check)\b/g),
          ].find(([text]) => kinds.some((kind) => checkKind(text) === kind))?.[0]
        : undefined
      const results = names
        ? names.map((name) => {
            const path = name.replace(/^\.\//, '')
            const matches = candidates.filter((i) => i.target === path || i.target.endsWith('/' + path))
            return matches.length === 1 ? matches[0] : undefined
          })
        : command
          ? candidates.filter((i) => i.target === command || i.target.startsWith(command + ' '))
          : candidates
      const label = labels[op]
      if (!results.length || results.some((i) => !i)) warnings.add(label + '缺少对应回执')
      for (const item of results) {
        if (!item) continue
        if (item.undone) continue
        const state = item.command?.state ?? item.row.state
        if (item.stale || (undone && verification)) warnings.add(label + '结果已过期，请重新验证')
        else if (state !== 'succeeded')
          warnings.add(
            label + (['failed', 'cancelled', 'denied', 'stopped', 'interrupted'].includes(state) ? '未成功' : '待核对'),
          )
      }
    }
  }
  return [...warnings]
}
