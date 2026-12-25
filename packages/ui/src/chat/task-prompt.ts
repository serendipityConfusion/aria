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
