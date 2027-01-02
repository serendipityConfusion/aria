// These labels can become the first line of a user's message. They must be
// bounded plain text, never a command or a skill invocation.
export function validQuestionOptions(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= 6 &&
    value.every(
      (item) =>
        typeof item === 'string' &&
        item.length > 0 &&
        item.length <= 80 &&
        item.trim() === item &&
        item.isWellFormed() &&
        !/^[/$]|[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(item),
    ) &&
    new Set(value).size === value.length
  )
}
