// The trace uses summaries only. Suppress credential-bearing values before
// rendering excerpts in event names, details and turn headings.
export function display(value: string) {
  return /(?:authorization|cookie|x-api-key)\s*:|\bbearer\s+|(?:token|api[ _-]?key|secret|password|passwd)["']?\s*[:=]|--(?:token|password|api-key)\s+|\bsk-[A-Za-z0-9_-]{12,}|-----BEGIN [\w ]*PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|<(?:think|reasoning)>/i.test(
    value,
  )
    ? '已隐藏敏感内容'
    : value
}

export function turnTitle(text?: string) {
  if (!text) return ''
  const firstLine = display(text).trim().split(/\r?\n/, 1)[0] ?? ''
  const brief = Array.from(firstLine).slice(0, 80).join('')
  return brief.length < firstLine.length ? brief + '…' : brief
}

export function approvalTitle(agent?: string, title?: string) {
  return [turnTitle(agent), turnTitle(title)].filter(Boolean).join(' · ') || 'Codex 请求'
}
