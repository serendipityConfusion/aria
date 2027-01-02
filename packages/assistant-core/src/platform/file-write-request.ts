import { projectIntent } from '@aria/contracts/project-intent'
export { projectIntent, conflictingProjectActions, development } from '@aria/contracts/project-intent'
export const writePreviewInstruction =
  '本轮写入需先预览。目标和内容明确时，请调用 files.write 提交候选内容，由宿主展示差异并等待用户确认。不要用文字询问代替预览。'

// Only inspect the user's request. A tool result or model proposal cannot authorize a write.
export function asksWritePreview(query: string) {
  return /(?:(?:写入|修改|保存)前(?:请)?(?:先)?(?:让我)?确认|先(?:让我|给我)?(?:预览|确认)|(?:确认|同意)后再(?:写|改|保存)|\b(?:ask before writing|preview first)\b)/iu.test(
    query.normalize('NFKC').replace(/\s+/gu, ' '),
  )
}

// A short continuation refers to the last substantive user message in this task.
// Do not fall back to the original goal: it can be truncated or superseded.
export function isProjectContinuation(text: string) {
  return /^(?:继续|接着做|继续执行|continue)[。.!！]?$/iu.test(text.trim())
}

export function projectRequest(
  query: string,
  history: readonly { role: string; seq: number; content: string }[],
  origin: number,
  through: number,
) {
  if (!isProjectContinuation(query)) return query
  return (
    history.findLast(
      (m) => m.role === 'user' && m.seq >= origin && m.seq < through && !isProjectContinuation(m.content),
    )?.content ?? ''
  )
}

// Text can suggest a mode, but only an explicit task choice can grant it.
export function projectConstraints(
  query: string,
  selected: import('@aria/contracts').ProjectMode = 'auto',
  skillId?: string,
) {
  if (selected === 'auto') return { mode: 'explain', write: false, run: false } as const
  return projectIntent(query, selected, skillId)
}

export function requestsFileWrite(query: string) {
  return projectIntent(query).write
}
