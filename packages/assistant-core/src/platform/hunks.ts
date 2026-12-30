import type { ScratchChange } from '@aria/contracts'

function lineCount(text: string) {
  let count = text.length && !text.endsWith('\n') ? 1 : 0
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++
  return count
}

// Keep newline characters in each line, including CRLF and a missing final newline.
// Bound LCS memory and fall back to a single file approval on large changes.
export function hunks({ before, after }: ScratchChange) {
  if (before === null || after === null) return []
  // Avoid splitting millions of short lines before the LCS budget check.
  if (before.length + after.length > 2 * 1024 * 1024) return []
  if ((lineCount(before) + 1) * (lineCount(after) + 1) > 500000) return []
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [],
    b = after.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const width = b.length + 1
  const matrix = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j
      matrix[at] = a[i] === b[j] ? 1 + matrix[at + width + 1]! : Math.max(matrix[at + 1]!, matrix[at + width]!)
    }
  const parts: { line: number; before: string; after: string }[] = []
  let i = 0,
    j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const start = i,
      next = j
    while ((i < a.length || j < b.length) && a[i] !== b[j]) {
      const at = i * width + j
      if (j === b.length || (i < a.length && matrix[at + width]! >= matrix[at + 1]!)) i++
      else j++
    }
    parts.push({ line: start + 1, before: a.slice(start, i).join(''), after: b.slice(next, j).join('') })
    if (parts.length > 64) return []
  }
  return parts.length > 1 ? parts : []
}

export function selectedChange(change: ScratchChange, ids: unknown) {
  const parts = hunks(change)
  if (
    !parts.length ||
    !Array.isArray(ids) ||
    !ids.length ||
    new Set(ids).size !== ids.length ||
    ids.some((i) => !Number.isInteger(i) || i < 0 || i >= parts.length)
  )
    throw Error('INVALID_MESSAGE')
  const lines = change.before!.match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!ids.includes(i)) continue
    const part = parts[i]!
    lines.splice(part.line - 1, part.before.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0, part.after)
  }
  const after = lines.join('')
  if (after === change.before) throw Error('INVALID_MESSAGE')
  return { ...change, after }
}
