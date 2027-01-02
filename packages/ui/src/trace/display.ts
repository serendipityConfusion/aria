import { traceText as display } from '@aria/contracts/trace-text'
export { display }

export function turnTitle(text?: string) {
  if (!text) return ''
  const firstLine = display(text).trim().split(/\r?\n/, 1)[0] ?? ''
  const brief = Array.from(firstLine.slice(0, 160)).slice(0, 80).join('')
  return brief.length < firstLine.length ? brief + '…' : brief
}

export function approvalTitle(agent?: string, title?: string) {
  return [turnTitle(agent), turnTitle(title)].filter(Boolean).join(' · ') || 'Codex 请求'
}
