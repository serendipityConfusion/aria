import { asksDirectoryScope } from '../../../platform/directory-scope.js'
import { countExtension } from '@aria/contracts/file-count'
import type { FileFilter, FileCandidate } from '@aria/contracts'

function plain(s: string) {
  return s.trim().replace(/^[“「"『'](.*)[”」"』']$/u, '$1')
}
function filter(keyword: string, mode: FileFilter['mode'], extension = ''): FileFilter | null {
  return [...keyword].length > 128 ? null : { keyword, mode, extension: extension.toLowerCase() }
}
const suffix = /^\*?\.([a-z0-9_+-]{1,32})$/iu
const fileEnding = /\.[a-z0-9_+-]{1,32}$/iu
// 只解析本轮输入。命令的参数当作一个字面量，不解释 shell 参数或正则。
export function fileSearch(text: string): FileFilter | null {
  let q = text.trim()
  if (!q.isWellFormed() || q.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(q)) return null
  if (asksDirectoryScope(q)) return null
  const command = q.match(/^(grep|find)\s+(.+)$/iu)
  if (command) {
    const term = plain(command[2]!)
    if (!term.trim()) return null
    if (command[1]!.toLowerCase() === 'grep') return filter(term, 'any')
    const ext = term.match(suffix)?.[1]
    return filter(ext || term === '*' ? '' : term, 'name', ext)
  }
  const extension = countExtension(q)
  if (extension !== null) return filter('', 'count', extension)
  // 保留原请求给选读和汇总模型，磁盘匹配仅使用前面的检索条件。
  q = q
    .replace(
      /(?:[，,。]\s*(?:并且?|然后|再)?|并且?|然后|再)\s*(?:请|帮我)?(?:总结|概括|分析|读取|对比|比较|汇总|提取|解释|回答|(?:只|仅)(?:要|需|返回|显示|看|给)|(?:不要|不用|无需|不|别)(?:自动)?读).*$/u,
      '',
    )
    .trim()
  if (/不要|不用|禁止|无需|别查|别搜|如何|怎么|脚本|帮我写|写一|介绍|支持.*吗|是什么|取消|停止/u.test(q)) return null
  const verb = q.match(
    /列出|列一下|有哪些|文件列表|看看|查找|检索|搜索|查一下|找一下|搜一下|找找|帮我找|(?:总结|汇总|分析|对比|比较|读取)(?=(?:一下)?(?:绑定的?|当前|这个|该)?(?:文件夹|目录))/u,
  )
  if (!verb) return null
  let subject = q
    .slice(verb.index! + verb[0].length)
    .trim()
    .replace(/^[：:\s]+|[。？?！!]$/gu, '')
    .replace(
      /^(?:一下)?(?:绑定的?|当前|这个|该|所有的?|全部的?)?(?:(?:文件夹|目录)(?:下|中|里)?的?)?(?:所有的?|全部的?|都?有哪些|都?有什么|两(?:个|份))?\s*/u,
      '',
    )
  const byName = /文件名|名字|名为|名称/u.test(subject) || /按文件名/u.test(q.slice(0, verb.index))
  const context = /文件|目录|日志/u.test(q)
  // 未提文件场景时仅接受明显的路径或常见无后缀文件，避免把问答误当成磁盘操作。
  if (!context && !fileEnding.test(subject) && !/^(?:README|LICENSE|Dockerfile|Makefile|CHANGELOG)$/iu.test(subject))
    return null
  if (/周报/u.test(q) && !byName && !fileEnding.test(subject) && (!/文件$/u.test(subject) || /周报目录/u.test(subject)))
    return null

  const quoted = subject.match(/[“「"『'](.+?)[”」"』']/u)?.[1]
  const extMatch = subject.match(/(?:^|的\s*|\s+)(?:\*?\.)?([a-z0-9_+-]{1,32})\s*(?:格式的?)?文件$/iu)
  const logs = /日志文件$/u.test(subject) || (!byName && /^(?:.*的)?日志$/u.test(subject))
  const ext = extMatch?.[1] ?? subject.match(suffix)?.[1] ?? (logs ? 'log' : '')
  if (extMatch) subject = subject.slice(0, extMatch.index)
  else if (suffix.test(subject)) subject = ''
  else if (logs) subject = subject.replace(/日志(?:文件)?$/u, '')
  const value =
    quoted ??
    subject
      .replace(
        /^(?:(?:文件名(?:称)?|名称|名字|名为|文件)(?:中|里)?)?(?:正文|内容)?(?:叫做|为|包含|含有|关于|带有|提到|含|有|是)?[\s：:]*/u,
        '',
      )
      .replace(/(?:的)?(?:文件|列表)$/u, '')
      .replace(/的$/u, '')
      .trim()
  const keyword = !quoted && !byName && /^(?:所有|全部|有哪些|目录|文件夹|文件|列表)$/u.test(value) ? '' : value
  const mode =
    byName || !keyword || !context || (fileEnding.test(keyword) && !/包含|正文|内容|含有/u.test(q)) ? 'name' : 'any'
  return filter(keyword, mode, ext)
}

export function requestedTextFile(query: string) {
  const value = query.trim().match(/^(?:请帮我|帮我|请)?(?:读取|总结|概括|分析|打开)(?:一下)?文件[\s：:]+(.+)$/u)?.[1]
  return value ? plain(value) : null
}

// 列举目录、只看路径和禁止读取是硬约束，不由模型决定是否遵守。
export function wantsFileSelection(query: string, filter: FileFilter) {
  if (filter.mode === 'count') return false
  const q = query.trim()
  if (/^(?:find|grep)\s/iu.test(q)) return !!(filter.keyword || filter.extension)
  if (
    /(?:只|仅)(?:需|要)?(?:文件名|路径|查找|检索|搜索|列|显示|看|返回|给|找)|(?:不|别|禁止|无需|不用|不要)(?:再|自动)?(?:读|打开|查看|传输|发送)/u.test(
      q,
    )
  )
    return false
  if (/(?:总结|汇总|分析|对比|比较|读取)(?:一下)?(?:绑定的?|当前|这个|该)?(?:文件夹|目录)/u.test(q)) return true
  if (
    /(?:文件|目录|日志|[，,。])\s*(?:并且?|然后|再)?(?:请|帮我)?(?:总结|概括|分析|读取|对比|比较|汇总|提取|解释|回答)/u.test(
      q,
    )
  )
    return true
  return !!(filter.keyword || filter.extension) && !/列出|列一下|列表|有哪些|有什么/u.test(q)
}
export function pathOnly(file: FileCandidate) {
  return (
    !file.line &&
    /\.(?:pdf|png|jpe?g|gif|webp|bmp|heic|ico|tiff?|zip|rar|7z|gz|xz|tar|docx?|xlsx?|pptx?|pages|numbers|keynote|mp[34]|mov|m4a|avi|wav|flac|dmg|exe|dylib|class|jar|woff2?|ttf|otf)$/iu.test(
      file.path,
    )
  )
}
export function readable(file: FileCandidate) {
  return !pathOnly(file) && (file.size ?? 0) <= 65536
}
