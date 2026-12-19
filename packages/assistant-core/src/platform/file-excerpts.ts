// 续读判断与最终汇总共用摘录策略。短文件保留原文，长文件以首个命中行作为摘录中心。
// 由调用方核算整个请求的预算，避免只计算正文而遗漏路径、工具和 JSON 的开销。
export function fitFileExcerpts<T>(
  files: readonly ({ text: string; line?: number } | null)[],
  fit: (excerpts: readonly (string | undefined)[]) => T | undefined,
): T | undefined {
  const sources = files.map((file) => {
    if (!file) return null
    const chars = Array.from(file.text)
    const line = file.line ?? 1
    let start = 0,
      n = 1
    for (let i = 0; i < chars.length && n < line; i++) {
      if (chars[i] === '\n') {
        n++
        start = i + 1
      }
    }
    return { chars, start }
  })
  let low = 1,
    high = Math.max(...sources.map((s) => s?.chars.length ?? 0))
  let best: T | undefined
  while (low <= high) {
    const limit = Math.floor((low + high) / 2)
    const excerpts = sources.map((source) => {
      if (!source || source.chars.length <= limit) return undefined
      const { chars, start } = source
      const offset = Math.min(chars.length - limit, Math.max(0, start - Math.floor(limit / 4)))
      return chars.slice(offset, offset + limit).join('')
    })
    const result = fit(excerpts)
    if (result !== undefined) {
      best = result
      low = limit + 1
    } else high = limit - 1
  }
  return best
}
