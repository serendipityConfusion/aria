export const hiddenTraceText = '已隐藏敏感内容'
export const traceTextLimit = 16384

// Apply to the assembled field, never an individual streaming fragment. Keep
// secrets out of titles, search indexes and persisted provider summaries alike.
export function traceText(value) {
  if (
    /(?:<!--\s*aria-|<\|(?:im_start|start_header_id)\|>\s*(?:system|developer)|\bgh[pousr]_[a-z0-9]{16,}|\bgithub_pat_[a-z0-9_]{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[a-z0-9-]{10,})/i.test(
      value,
    )
  )
    return hiddenTraceText
  return /(?:authorization|cookie|x-api-key)["']?\s*:|\bbearer\s+|(?:token|api[ _-]?key|secret|password|passwd|密码|密钥)["']?\s*[:=：]|--(?:token|password|api-key)\s+|\bsk-[A-Za-z0-9_-]{12,}|-----BEGIN [\w ]*PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|<\/?(?:think|thinking|reasoning|system)(?:\s|>)|(?:encrypted_content|rawContent|redacted_thinking|thoughtSignature)["']?\s*[:=]/i.test(
    value,
  )
    ? hiddenTraceText
    : value
}

export function publicReasoning(value, kind) {
  const text = traceText(value.replaceAll('\0', '').toWellFormed()).trim()
  if (!text) return
  if (text === hiddenTraceText) return { kind: 'hidden', text }
  if (text.length <= traceTextLimit) return { kind, text }
  return { kind, text: text.slice(0, traceTextLimit).toWellFormed(), truncated: true }
}
