import type { CodexSummary, ConversationItem } from '@aria/contracts'
import type { Board } from '@aria/contracts/workflows'
import { visibleHistory } from './efficiency'

export const taskStates = ['全部', '待处理', '运行中', '已完成', '失败', '已取消'] as const
export type TaskFilter = (typeof taskStates)[number]
export type TaskItem = {
  id: string
  source: '对话' | 'Codex' | '多步骤'
  title: string
  state: Exclude<TaskFilter, '全部'>
  detail: string
  archived?: boolean
  updated: number
  conversation?: string
}

export const flowStates = {
  confirm: '待确认',
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  check: '待核对',
  review: '待验收',
  stopped: '已终止',
  done: '已完成',
}
const labels = {
  permission: '等待授权',
  shell: '确认运行命令',
  write: '确认写入文件',
  calendar: '确认创建日程',
  reconcile: '核对日程回执',
  device: '等待设备',
  retry: '失败待恢复',
  input: '等待补充',
  paused: '任务已暂停',
  files: '选择文件',
}

function conversationTask(row: ConversationItem | CodexSummary): TaskItem | undefined {
  const common = { title: row.title, updated: row.updated ?? 0, archived: !!row.archived }
  if ('id' in row) {
    if (row.status === 'idle' && !row.waiting) return
    const state =
      row.waiting || row.status === 'interrupted'
        ? '待处理'
        : row.status === 'completed'
          ? '已完成'
          : row.status === 'failed'
            ? '失败'
            : '运行中'
    return {
      ...common,
      source: 'Codex',
      id: row.id,
      state,
      detail: row.waiting ? '待确认' : row.status === 'interrupted' ? '已中断' : state,
    }
  }
  if (!row.attention && !row.latestTask) return
  const state =
    row.attention || row.latestTask === 'waiting_input'
      ? '待处理'
      : row.latestTask === 'failed'
        ? '失败'
        : row.latestTask === 'completed'
          ? '已完成'
          : row.latestTask === 'cancelled'
            ? '已取消'
            : '运行中'
  return {
    ...common,
    source: '对话',
    id: row.conversationId,
    conversation: row.conversationId,
    state,
    detail: row.attention ? labels[row.attention] : row.latestTask === 'waiting_input' ? '等待补充' : state,
  }
}
export function taskItems(items: ConversationItem[], agents: CodexSummary[], board?: Board) {
  const rows: TaskItem[] = []
  const attached = new Map<string, TaskItem>()
  for (const run of board?.runs ?? []) {
    const state =
      run.status === 'done'
        ? '已完成'
        : run.status === 'stopped'
          ? '已取消'
          : run.status === 'queued' || (run.status === 'running' && !run.reason)
            ? '运行中'
            : '待处理'
    const row: TaskItem = {
      source: '多步骤',
      id: run.id,
      title: run.template.name + (run.replay ? ' · 重放阶段 ' + (run.replay.from + 1) : ''),
      state,
      updated: run.started,
      detail:
        (run.status === 'running' && run.reason ? '待授权或核对' : flowStates[run.status]) +
        ' · ' +
        run.results.length +
        '/' +
        run.template.stages.length,
    }
    if (run.conversation) {
      row.conversation = run.conversation
      attached.set(run.conversation, row)
    }
    rows.push(row)
  }
  const all = [...items, ...agents]
  const visible = new Set(visibleHistory(all))
  for (const item of all) {
    const row = conversationTask(item)
    // Handoff sources may still have an actionable permission or recovery request.
    if (!row || (!visible.has(item) && row.state !== '待处理')) continue
    const parent = row.conversation && attached.get(row.conversation)
    if (parent) {
      if (row.state === '待处理') {
        parent.state = row.state
        parent.detail = row.detail + ' · ' + parent.detail
      }
    } else rows.push(row)
  }
  const rank = (row: TaskItem) => (row.state === '待处理' ? 0 : row.state === '运行中' ? 1 : 2)
  return rows.sort((a, b) => rank(a) - rank(b) || b.updated - a.updated)
}
export function matchTask(row: TaskItem, filter: string, query: string) {
  return (
    (filter === '全部' || filter === row.state || (filter === '失败' && row.detail === labels.retry)) &&
    [row.title, row.source, row.detail, row.state].some((value) =>
      value.toLowerCase().includes(query.trim().toLowerCase()),
    )
  )
}
