// The composer and the host must agree on which requests can run without a model.
// null means no count, '' means all extensions. Only accept a single aggregate.
export function countExtension(text) {
  const q = text.trim()
  if (!q.isWellFormed() || q.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(q)) return null
  const command = q.match(/^count\s+(?:\*|\*?\.([a-z0-9_+-]{1,32}))$/iu)
  if (command) return command[1]?.toLowerCase() ?? ''
  if (/^(?:grep|find|count|\/)/iu.test(q)) return null

  const question = q.replace(/[\s，,。？?！!：:]/gu, '')
  if (!question.includes('文件')) return null
  const indirect = /不要|不用|禁止|无需|别|不统计|不查询|如何|怎么|脚本|写个|举例|命令|教程|支持|取消|停止|数量级/u
  const restricted =
    /包含|含有|文件名|内容|大小|行数|字数|列出|分别|各有|每个|按.+统计|路径|非递归|不含|不包括|只看|仅当前|第[一1]层|顶层|隐藏|排除|最近|昨天|今天|大于|小于|去重|[“「"'《/\\]/u
  const folders = /(?:多少|几)种|文件夹(?:数量|总数|数目)|(?:多少|几)(?:个|份)?文件夹/u
  if (indirect.test(question) || restricted.test(question) || folders.test(question)) return null

  const howMany = /(?:多少|几)(?:个|份)?(?:\*?\.?[a-z0-9_+-]{1,32})?(?:格式的?|类型的?)?文件(?!夹)/iu
  const total = /文件(?:一共|总共|共有|总计|总的|的|有|是|为)*(?:总数|数量|个数|数目|多少|几个|总量|数(?:是|有|$))/u
  const tally = /(?:统计|数一数|数一下|数数|计数).*文件$/u
  if (!howMany.test(question) && !total.test(question) && !tally.test(question)) return null
  const ext = question.match(/\*?\.?([a-z][a-z0-9_+-]{0,31})(?:格式的?|类型的?)?文件(?!夹)/iu)?.[1]
  if (/(?:和|或|与|、)[*.a-z0-9_+-]+文件|(?:图片|视频|音频|文本|日志|代码|压缩|合同|周报)文件/iu.test(question))
    return null
  return ext?.toLowerCase() ?? ''
}
