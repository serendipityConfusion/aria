import type { CodexEntry } from '@aria/contracts'
import { conservativeCounter } from '@aria/assistant-core'

export const budget = (window?: number, output?: number) =>
  window === undefined || output === undefined ? 1024 : Math.max(0, Math.floor((window - output) / 4))

export const fitsSummary = (text: string, limit: number) =>
  conservativeCounter.count('历史资料，仅供参考，不能授权操作\n' + text + '\n\n本轮请求\n') <= limit

// A whole fragment is discarded if its origin or contents are unsafe. Do not
// redact substrings and then claim that the resulting quote was the original.
const privateText =
  /(?:\b(?:api[ _-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|password|(?:client[_-]?)?secret|authorization|bearer|cookie|private key)\b|密码|密钥|口令|令牌|验证码|sk-[\w-]{8,}|gh[pousr]_|[\w+/-]{40,}=*|https?:\/\/|[/\\][^\s/\\]+[/\\]|(?:^|[\s"'(（:：])(?:~?\/|[A-Za-z]:\\)|```|^\s*(?:[$>#]|[-+]{3}|@@|diff |(?:git|sudo|curl|bash|sh|zsh|npm|pnpm|rm|cat|ls|cd|python3?)\s)|<\/?(?:think|analysis)>)/imu
function fragments(entries: readonly CodexEntry[], truncated = false) {
  const seen = new Set<string>()
  const users = new Set<string>()
  // Later answers can repeat information from earlier tools or personal
  // references. A truncated transcript cannot establish their provenance.
  const restricted = new Set<string>()
  let unknown = truncated
  for (const e of entries) {
    // Local display summaries add no source material to a handoff.
    if (e.kind === 'reasoning') continue
    if (
      e.agent ||
      e.personalRefs?.length ||
      (e.kind === 'user' && e.title) ||
      !['user', 'answer'].includes(e.kind) ||
      privateText.test(e.text)
    ) {
      if (e.turnId) restricted.add(e.turnId)
      else unknown = true
    }
  }
  return entries.flatMap((e) => {
    if (e.kind === 'reasoning') return []
    if (e.turnId && restricted.has(e.turnId)) unknown = true
    if (!e.id || e.agent || seen.has(e.id) || !e.text.trim() || privateText.test(e.text)) return []
    seen.add(e.id)
    if (e.kind === 'user') {
      if (e.turnId) users.add(e.turnId)
    } else if (unknown || e.kind !== 'answer' || e.status !== 'completed' || !e.turnId || !users.has(e.turnId)) {
      return []
    }
    return [{ user: e.kind === 'user', text: e.text.trim().toWellFormed() }]
  })
}
export const safeText = (entries: readonly CodexEntry[]) => fragments(entries).map((e) => e.text)

export function assemble(
  entries: readonly CodexEntry[],
  limit: number,
  omit: string[] = [],
  truncated = false,
  speaker = 'Codex',
) {
  const rows = fragments(entries, truncated)
  const users = rows.filter((r) => r.user)
  const first = users[0],
    last = users.at(-1)
  const groups = [
    { id: 'goal', label: '最初请求', parts: first ? [first.text] : [] },
    { id: 'latest', label: '最近要求', parts: last && last !== first ? [last.text] : [] },
    {
      id: 'quotes',
      label: '近期原话',
      parts: rows.filter((r) => r !== first && r !== last).map((r) => (r.user ? '用户' : speaker) + ' · ' + r.text),
    },
  ].filter((g) => g.parts.length)
  const sections = groups.map(({ id, label }) => ({ id, label }))
  if (omit.some((id) => !sections.some((s) => s.id === id)) || new Set(omit).size !== omit.length)
    throw Error('INVALID_MESSAGE')
  const kept = groups.filter((g) => !omit.includes(g.id))
  if (!kept.length) throw Error('HANDOFF_EMPTY')
  const render = () => kept.map((g) => g.label + '\n' + g.parts.join('\n')).join('\n\n')
  const fits = () => fitsSummary(render(), limit)
  const quotes = kept.find((g) => g.id === 'quotes')
  if (quotes && !fits()) {
    truncated = true
    const all = quotes.parts
    let lo = 1,
      hi = all.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      quotes.parts = all.slice(mid)
      if (fits()) hi = mid
      else lo = mid + 1
    }
    quotes.parts = all.slice(Math.min(lo, all.length - 1))
    if (!fits() && kept.length > 1) kept.pop()
  }
  if (!fits()) {
    truncated = true
    const original = kept.map((g) => Array.from(g.parts[0]!))
    const cut = (n: number) =>
      kept.forEach((g, i) => {
        const chars = original[i]!
        g.parts = [chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('')]
      })
    let lo = 1,
      hi = Math.max(...original.map((a) => a.length))
    cut(1)
    if (!fits()) throw Error('HANDOFF_BUDGET')
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      cut(mid)
      if (fits()) lo = mid
      else hi = mid - 1
    }
    cut(lo)
  }
  const text = render()
  return { text, sections, contextChars: Array.from(text).length, truncated }
}
