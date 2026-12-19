import type { FileCandidate, ReportFilter } from '@aria/contracts'

function weekOf(date: Date) {
  const thursday = new Date(date)
  thursday.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7))
  thursday.setUTCHours(0, 0, 0, 0)
  const year = thursday.getUTCFullYear()
  return { year, week: Math.ceil(((thursday.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7) }
}
function weekNumber(text: string) {
  return (
    Number(
      text
        .match(
          /(?:第\s*|(?<!\d))0?([1-9]|[1-4]\d|5[0-3])\s*周(?!期)|(?:^|[^a-z])w(?:eek)?[ _-]*0?([1-9]|[1-4]\d|5[0-3])(?!\d)/iu,
        )
        ?.slice(1)
        .find(Boolean),
    ) || undefined
  )
}
const read = /总结|概括|分析|提取|读取|汇总|解读|看看|打开/u
const list = /列出|列一下|有哪些|列表|查找|搜索|检索|找一下|搜一下|找找|目录[下里中]的文件/u
function unquote(s: string) {
  return s.trim().replace(/^[“「"『'](.+)[”」"』']$/u, '$1')
}
// 只处理本条用户消息。grep 的参数整体视作一个字面量，永不解释为命令行。
export function reportSearch(text: string, now = new Date()): ReportFilter | null {
  const q = text.trim()
  if (q.length > 1024 || !q.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(q)) return null
  const literal = q.match(/^grep\s+(.+)$/iu)?.[1]
  if (literal) {
    const keyword = unquote(literal)
    return keyword && [...keyword].length <= 128 ? { keyword, week: 0, year: 0 } : null
  }
  if (
    /\.md|[/\\]|\.\.|不要|不用|禁止|无需|别读|别查|模板|怎么|如何|写一|帮我写|撰写|生成|是什么|示例|取消|停止|支持.*吗|(?:总结|概括|分析).*周报[：:]/iu.test(
      q,
    )
  )
    return null
  if (!/周报|文件|目录|^第\s*\d+\s*周|^(?:最新|最近)(?:的)?(?:一份|一个)?[。！]?$/u.test(q)) return null
  if (!read.test(q) && !list.test(q) && !/^(?:第\s*\d+\s*周|最新|最近|本周|上周|这周)/u.test(q)) return null
  const relative = /上周|本周|这周/u.test(q)
    ? weekOf(new Date(now.getTime() + 8 * 3600000 - (/上周/u.test(q) ? 7 * 86400000 : 0)))
    : undefined
  const week = weekNumber(q) ?? relative?.week ?? 0
  if (!week && /第\s*\d+\s*周/u.test(q)) return null
  const explicitYear = Number(q.match(/(?<!\d)20\d\d(?!\d)/u)?.[0])
  const year = explicitYear || relative?.year || 0
  const explicit =
    q.match(/[“「"『'](.+?)[”」"』']/u)?.[1] ??
    q.match(/(?:包含|关于|含有|提到|涉及|有关)\s*(.+?)\s*的(?:周报|文件)/u)?.[1] ??
    q.match(/(?:周报|目录|文件)(?:中|里|下)?(?:搜索|检索|查找|搜一下|找一下)\s*(.+)$/u)?.[1] ??
    q.match(/(?:搜索|检索|查找|搜一下)(?:周报|文件|目录)(?:中的|里的|[：:\s]+)(?!文件$)(.+)$/u)?.[1]
  const topic =
    !week && !year
      ? q.match(/(?:总结|概括|分析|读取|查找|搜索|检索|汇总)(?:一下)?\s*(.{1,128}?)的周报/u)?.[1]
      : undefined
  const keyword = unquote(explicit ?? (topic && !/最新|最近|目录|所有|全部|我的|一份/u.test(topic) ? topic : ''))
  return [...keyword].length <= 128
    ? { keyword, week, year, ...(relative && !explicitYear ? { allowUndated: true as const } : {}) }
    : null
}
// Mac 已在截断前完成匹配。服务端仅排序，不按文件名二次过滤正文命中。
export function matchReports(query: string, files: FileCandidate[], truncated: boolean) {
  const sorted = [...files].sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path, 'zh-CN'))
  const latest = /最新|最近(?:修改|更新|的?一份)/u.test(query)
  const q = query.trim()
  const listing =
    /^grep\s/iu.test(q) ||
    /列出|列表|列一下|有哪些/u.test(q) ||
    (list.test(q) &&
      !/(?:总结|读取|提取|分析|汇总|概括|打开|解读)/u.test(
        q.replace(/(?:包含|关于|含有|提到|涉及|有关).+?的(?:周报|文件)/gu, ''),
      ))
  const auto =
    !listing &&
    !truncated &&
    (sorted.length === 1 || (latest && sorted.length > 1 && sorted[0]!.modified > sorted[1]!.modified))
  const filter = reportSearch(query)
  return {
    files: sorted,
    unmatched: !sorted.length && !!(filter?.week || filter?.year || filter?.keyword),
    truncated,
    select: !listing && !auto && !truncated && sorted.length > 1,
    auto,
  }
}
