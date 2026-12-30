// 续读判断与最终汇总共用摘录策略。短文件保留原文，长文件以首个命中行作为摘录中心。
// 由调用方核算整个请求的预算，避免只计算正文而遗漏路径、工具和 JSON 的开销。
export function fitFileExcerpts<T>(
  files: readonly ({ text: string; line?: number } | null)[],
  fit: (excerpts: readonly (string | undefined)[]) => T | undefined,
): T | undefined {
  const sources = files.map((file) => {
    if (!file) return null
    const { text, line = 1 } = file
    let start = 0
    for (let n = 1; n < line; n++) {
      const newline = text.indexOf('\n', start)
      if (newline < 0) break
      start = newline + 1
    }
    return { text, start }
  })
  let low = 1,
    high = Math.max(...sources.map((s) => s?.text.length ?? 0))
  let best: T | undefined
  while (low <= high) {
    const limit = Math.floor((low + high) / 2)
    const excerpts = sources.map((source) => {
      if (!source || source.text.length <= limit) return undefined
      const { text, start } = source
      let offset = Math.min(text.length - limit, Math.max(0, start - Math.floor(limit / 4)))
      // Slice the original string without allocating one array entry per code point.
      let end = offset + limit
      if (offset && /[\uDC00-\uDFFF]/u.test(text[offset]!)) offset--
      if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end]!)) end++
      return text.slice(offset, end)
    })
    const result = fit(excerpts)
    if (result !== undefined) {
      best = result
      low = limit + 1
    } else high = limit - 1
  }
  return best
}
