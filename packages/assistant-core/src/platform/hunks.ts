import type { ScratchChange } from '@aria/contracts'

import { hunks } from '@aria/contracts/hunks'
export { hunks }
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
