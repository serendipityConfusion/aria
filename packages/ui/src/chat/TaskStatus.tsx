import { Square } from 'lucide-react'
import type { ChatSnapshot } from '@aria/contracts'
import { failureTitle, reasons } from '../Progress'
import { display } from '../trace/display'
import { pendingId, permissionTitle } from '../trace/pending'
import { statusFailure, uncertainCommand } from './task-prompt'

function locate(id: string) {
  const card = document.querySelector<HTMLElement>('[data-pending="' + CSS.escape(id) + '"]')
  if (!card) return
  card.tabIndex = -1
  card.focus({ preventScroll: true })
  card.scrollTop = 0
  card.scrollIntoView({ block: 'start' })
}

function failureDetail(snapshot: ChatSnapshot) {
  const task = snapshot.task!
  const waiting = snapshot.events.findLast((e) => e.taskId === task.taskId && e.type === 'task.waiting_input')
  const failure = statusFailure(snapshot)
  const events = failure?.stepId
    ? snapshot.events.filter((e) => e.stepId === failure.stepId && e.seq <= failure.seq)
    : []
  const code =
    task.status === 'failed'
      ? snapshot.events.findLast((e) => e.taskId === task.taskId && e.type === 'task.failed')?.data.code
      : waiting?.data.reason
  const reason = events.length
    ? failureTitle(events)
    : code === 'STEP_LIMIT'
      ? '已达到本轮处理步数上限，请缩小范围后再试。'
      : (reasons[String(code)] ?? '请查看上一步的执行记录')
  const plan = snapshot.project?.plan
  const progress = plan ? '计划已完成 ' + plan.completed + '/' + plan.steps.length : ''
  const step = events.find((e) => e.type === 'step.started')
  const stage =
    step && step.data.phase === 'project.shell' ? '项目命令' : step && step.data.phase === 'decision' ? '模型决策' : ''
  return { stage, reason, progress }
}

export function TaskStatus({
  snapshot,
  draft,
  setDraft,
  busy,
  retry,
  stop,
  restore,
  local,
  locked,
  stoppable,
}: {
  snapshot: ChatSnapshot
  draft: string
  setDraft: (text: string) => void
  busy: boolean
  retry: () => void
  stop: () => void
  restore: (() => void) | undefined
  local: boolean
  locked: boolean
  stoppable: boolean
}) {
  const task = snapshot.task
  if (!task) return null
  const { permission, write, fileChoices, status } = task
  const unknown = uncertainCommand(snapshot)
  const device = status === 'waiting_device'
  const waiting = status === 'waiting_input' || device
  const canRetry = waiting && task.retryAvailable && !unknown && !permission && !write
  const options =
    status === 'waiting_input' && !unknown && !fileChoices && !canRetry && !permission && !write
      ? task.inputChoices
      : undefined
  const selected = options?.find((option) => draft === option || draft.startsWith(option + '\n'))
  let title: string
  let detail = ''
  let link: string | undefined
  let action = '查看申请'
  if (permission) {
    const file = permission.toolId === 'files.write'
    title = file ? '待确认写入' : '等待授权'
    detail = file
      ? [
          permission.resource,
          permission.destination,
          new Date(permission.expiresAt).toLocaleTimeString() + ' 前有效',
        ].join(' · ')
      : permissionTitle(permission)
    link = pendingId.permission(permission)
    if (file) action = '查看差异'
  } else if (write) {
    const prepared = write.phase === 'prepared'
    const pending = write.phase === 'reconciling'
    title = prepared ? '待确认创建日程' : pending ? '日程待核对' : '等待日程回执'
    detail = write.device + ' · ' + write.calendar + (pending ? ' · 只查询原调用，不重复创建' : '')
    if (prepared || pending) link = pendingId.calendar(write)
    action = pending ? '前往核对' : '查看日程'
  } else if (unknown) {
    title = '命令回执未知'
    detail = display(unknown.command) + ' · 核对后请结束任务再发送，草稿会保留。'
  } else if (fileChoices) {
    title = '等待选择文件'
    action = '查看文件'
    link = pendingId.files(fileChoices.callId)
  } else if (device) title = canRetry ? '等待恢复连接' : '等待电脑上线'
  else if (canRetry) {
    const { stage, reason, progress } = failureDetail(snapshot)
    title = [restore ? '重试前需恢复原模式' : (stage || '上一步') + '失败，可重试', progress]
      .filter(Boolean)
      .join(' · ')
    detail = reason
  } else if (options?.length) {
    title = '等待选择'
    detail = '选好后可编辑，也可自填。'
  } else if (waiting) title = '等待补充'
  else if (status === 'running') {
    title = '正在处理'
    const plan = snapshot.project?.plan
    const current = plan?.steps[plan.completed]
    detail = [
      current && (current.length > 48 ? current.slice(0, 48) + '…' : current),
      task.stepBudget && task.stepBudget.used + ' / ' + task.stepBudget.limit + ' 步',
    ]
      .filter(Boolean)
      .join(' · ')
  } else if (status === 'failed') {
    title = '任务失败'
    detail = failureDetail(snapshot).reason
  } else return null

  return (
    <section
      className="step-pause task-status"
      aria-label="任务状态"
      data-tone={unknown || canRetry || status === 'failed' ? 'error' : status === 'running' ? 'running' : 'waiting'}
    >
      <div role="status">
        <strong className="task-hint">{title}</strong>
        <span>
          {detail}
          {locked && (detail ? ' · ' : '')}
          {locked && (local ? '模式与步数已锁定' : '步数已锁定')}
        </span>
      </div>
      <div className="step-actions">
        {stoppable && (
          <button className="stop" disabled={busy} onClick={stop}>
            <Square />
            停止
          </button>
        )}
        {link && <button onClick={() => locate(link)}>{action}</button>}
        {waiting && !permission && !write && (
          <>
            {canRetry && (
              <button disabled={busy} onClick={restore ?? retry}>
                {restore ? '恢复原模式以重试' : device ? '电脑已连接，继续' : fileChoices ? '重新检索' : '重试当前步骤'}
              </button>
            )}
            <button disabled={busy} onClick={stop}>
              结束任务
            </button>
          </>
        )}
      </div>
      {!!options?.length && (
        <div className="reply-options" role="radiogroup" aria-label="回复选项">
          {options.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name={'reply-' + task.taskId}
                checked={option === selected}
                disabled={busy}
                onChange={() => {
                  const extra = selected ? draft.slice(selected.length + 1) : draft
                  setDraft(extra ? option + '\n' + extra : option)
                }}
              />
              {option}
            </label>
          ))}
        </div>
      )}
    </section>
  )
}
