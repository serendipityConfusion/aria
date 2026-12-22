export const maxConversationTitle = 80

// Accept one change at a time so a stale rename cannot undo an archive.
export function historyChange(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1) {
    if (typeof value.archived === 'boolean') return { archived: value.archived }
    if (typeof value.title === 'string') {
      const title = value.title.trim()
      if (title && title.length <= maxConversationTitle && title.isWellFormed() && !/\p{Cc}|\p{Zl}|\p{Zp}/u.test(title))
        return { title }
    }
  }
  throw Error('INVALID_MESSAGE')
}
