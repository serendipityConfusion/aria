import type { ChatSnapshot, ProjectMode } from '@aria/contracts'

export type TaskPrompt = { id: string; label: string; upgrade?: 'modify' | 'verify' }

export function taskPrompt(
  snapshot: ChatSnapshot | undefined,
  projectMode: ProjectMode,
  onMac: boolean,
  files: ChatSnapshot['fileScope'] | undefined,
): TaskPrompt | undefined {
  const task = snapshot?.task
  if (!task) return
  if (task.stepBudget?.continueId)
    return { id: 'limit:' + task.taskId + ':' + task.stepBudget.used, label: '已达步数上限' }

  if (uncertainCommand(snapshot)) return
  if (
    !onMac ||
    projectMode !== 'auto' ||
    task.status !== 'waiting_input' ||
    files?.state !== 'selected' ||
    !files.directories?.length ||
    task.fileChoices ||
    task.permission ||
    task.write ||
    task.retryAvailable
  )
    return
  const pending = snapshot.events.findLast((e) => e.type === 'task.waiting_input' && e.taskId === task.taskId)?.data
  if (
    pending?.reason === 'PROJECT_MODE' &&
    pending.fileVersion === files.version &&
    typeof pending.modePromptSeq === 'number' &&
    pending.modePromptSeq === snapshot.messages.at(-1)?.seq &&
    (pending.upgrade === 'modify' || pending.upgrade === 'verify')
  )
    return {
      id: 'mode:' + task.taskId + ':' + pending.modePromptSeq,
      label: '选择本任务权限',
      upgrade: pending.upgrade,
    }
}

// ProjectStatus lists the current task's commands newest first. An ordinary
// follow-up question must never inherit a historical failure or a text match.
export function uncertainCommand(snapshot?: ChatSnapshot) {
  const task = snapshot?.task
  if (
    task?.status !== 'waiting_input' ||
    task.stepBudget?.continueId ||
    task.fileChoices ||
    task.permission ||
    task.write
  )
    return
  const command = snapshot?.project?.commands[0]
  if (command?.state === 'unknown' || command?.state === 'pending') return command
}

export function sendImpact(snapshot: ChatSnapshot | undefined) {
  const task = snapshot?.task
  if (!task) return
  const { permission, write, stepBudget } = task
  if (permission?.toolId === 'files.write')
    return {
      key: 'file:' + permission.requestId + ':' + permission.revision,
      title: '取消写入申请并发送？',
      detail: '将取消对「' + permission.resource + '」的本次写入申请，文件不会被写入。',
    }
  if (write?.phase === 'prepared')
    return {
      key: 'calendar:' + write.callId + ':' + write.revision,
      title: '取消日程确认并发送？',
      detail: '本次确认将作废，不会创建「' + write.title + '」。',
    }
  if (stepBudget?.continueId)
    return {
      key: 'limit:' + stepBudget.continueId,
      title: '结束暂停的任务并发送？',
      detail: '原任务将结束，不能再从当前步骤继续。已完成的操作会保留。',
    }
}

// Only suppress the exact failure currently explained in the task bar.
export function statusFailure(snapshot: ChatSnapshot) {
  const task = snapshot.task
  if (!task) return
  const retryable =
    task.status === 'waiting_input' &&
    task.retryAvailable &&
    !task.fileChoices &&
    !task.write &&
    !task.permission &&
    !task.stepBudget?.continueId &&
    !uncertainCommand(snapshot)
  if (task.status !== 'failed' && !retryable) return
  const last = snapshot.events.findLast(
    (e) =>
      e.taskId === task.taskId &&
      (e.type.startsWith('step.') ||
        e.type === 'turn.started' ||
        (task.status === 'failed' && e.type === 'task.failed' && e.data.code === 'STEP_LIMIT')),
  )
  if ((last?.type === 'step.failed' && last.stepId) || last?.type === 'task.failed') return last
}
