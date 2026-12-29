import type { ChatSnapshot, CodexSnapshot, PermissionCard, WriteCard } from '@aria/contracts'
import { approvalTitle } from './display.js'

// Keys identify live cards. Trace records identify the calls that led to them.
export type PendingItem = { kind: 'pending'; id: string; label: string; records: string[] }

export const pendingId = {
  permission: (card: PermissionCard) => 'permission:' + card.requestId,
  calendar: (card: WriteCard) => 'calendar:' + card.phase + ':' + card.callId,
  files: (callId: string) => 'files:' + callId,
  codex: (key: string) => 'codex:' + key,
}

export function permissionTitle(card: PermissionCard) {
  if (card.toolId === 'files.write') return '申请写入文件'
  if (card.shellRequest) return '申请运行本机命令'
  if (card.scriptRequest) return '申请运行技能脚本'
  if (card.onceOnly) return '申请调用插件工具'
  if (card.toolId === 'calendar.create') return '申请使用日程创建工具'
  if (card.toolId === 'calendar.free_busy') return '申请查询日历空档'
  if (card.operationId === 'files.list') return '申请浏览目录'
  if (card.operationId === 'files.stat') return '申请查询属性'
  if (card.operationId === 'files.count') return '申请统计文件'
  return card.toolId.endsWith('.search') ? '申请检索' : '申请读取'
}

function deviceItems(permission: PermissionCard | undefined, calendar: WriteCard | undefined, codex: boolean) {
  const items: PendingItem[] = []
  const tool = (callId: string) => (codex ? 'codex:aria:' : 'tool:') + callId
  if (permission) {
    const records = [tool(permission.callId)]
    if (!codex) records.push('permission:' + permission.callId)
    items.push({ kind: 'pending', id: pendingId.permission(permission), label: permissionTitle(permission), records })
  }
  if (calendar && (calendar.phase === 'prepared' || calendar.phase === 'reconciling')) {
    const records = [tool(calendar.callId)]
    if (!codex && calendar.phase === 'prepared') records.push('confirmation:' + calendar.callId)
    items.push({
      kind: 'pending',
      id: pendingId.calendar(calendar),
      label: calendar.phase === 'prepared' ? '确认创建日程' : '核对日程回执',
      records,
    })
  }
  return items
}

export function directPending(
  task: ChatSnapshot['task'] | undefined,
  prompt: Pick<PendingItem, 'id' | 'label'> | undefined,
) {
  if (!task) return []
  const items = deviceItems(task.permission, task.write, false)
  if (task.fileChoices) {
    const { callId } = task.fileChoices
    items.push({ kind: 'pending', id: pendingId.files(callId), label: '文件检索结果', records: ['tool:' + callId] })
  }
  if (prompt) items.push({ kind: 'pending', ...prompt, records: ['task:' + task.taskId] })
  return items
}

export function codexPending(snapshot?: CodexSnapshot) {
  if (!snapshot) return []
  const items = deviceItems(snapshot.devicePermission, snapshot.calendar, true)
  for (const request of snapshot.approvals) {
    const id = pendingId.codex(request.key)
    const records = [id]
    if (request.toolEntryId) records.push('codex:' + request.toolEntryId)
    const label = approvalTitle(request.agent, request.title)
    items.push({ kind: 'pending', id, label: label || 'Codex 请求', records })
  }
  return items
}
