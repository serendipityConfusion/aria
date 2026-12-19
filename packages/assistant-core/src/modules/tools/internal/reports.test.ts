import { expect, test } from 'vitest'
import { reportSearch, matchReports } from './reports.js'

test('仅检索用户要求查找或读取的既有资料，显式路径保持原读取流程', () => {
  for (const q of [
    '周报怎么写',
    '生成一份周报',
    '不要读取周报',
    '周报是什么',
    '周报模板',
    '请总结周报：进展是完成对账，风险是延期',
    '帮我写一封邮件介绍如何检索目录下的文件',
    '这个工具支持搜索周报吗？',
    '总结周报 2026/第 50 周.md',
    '解释 grep 用法',
    '帮我写周报',
    '如何总结周报',
    '周报',
  ])
    expect(reportSearch(q), q).toBeNull()
  for (const q of ['总结周报', '列出目录下的文件', '帮我看看本周周报', '查找周报', '帮我检索目录下的文件'])
    expect(reportSearch(q), q).not.toBeNull()
})
test('grep 只提取本次输入的字面量，不传递标志、命令或任意正则表达式', () => {
  for (const [q, keyword] of [
    ['grep a.b[1]', 'a.b[1]'],
    ['grep -n', '-n'],
    ['搜索周报中的「订单退款」', '订单退款'],
    ['总结包含 C++ 的周报', 'C++'],
    ['查找包含上线的文件', '上线'],
    ['总结关于支付的周报', '支付'],
    ['搜索周报 订单退款', '订单退款'],
    ['总结支付项目的周报', '支付项目'],
    ['在周报里搜索 延期', '延期'],
    ['搜索目录里的文件', ''],
    ['帮我在目录下查找包含上线的文件', '上线'],
    ['帮我搜索包含订单服务的周报', '订单服务'],
    ['帮我搜一下周报里的退款', '退款'],
  ] as const)
    expect(reportSearch(q)?.keyword, q).toBe(keyword)
  for (const q of ['grep ', 'grep a\nb', 'grep ' + '长'.repeat(129)]) expect(reportSearch(q), q).toBeNull()
})
test('周次使用 ISO 周和上海日期，年份不会误判成周次', () => {
  const now = new Date('2027-01-03T17:00:00Z')
  expect(reportSearch('总结上周周报', now)).toMatchObject({ week: 53, year: 2026, allowUndated: true })
  expect(reportSearch('总结本周的周报', now)).toMatchObject({ week: 1, year: 2027 })
  expect(reportSearch('帮我总结2026年第 50 周周报')).toEqual({ keyword: '', week: 50, year: 2026 })
  expect(reportSearch('总结2026周报')).toMatchObject({ week: 0, year: 2026 })
})
test('只在读取请求唯一命中或最新时间唯一时自动打开，列表、无结果、截断和并列时间均需等待', () => {
  const a = { path: '另一个.md', modified: 1 },
    b = { path: '子目录/文档.md', modified: 2 }
  expect(matchReports('总结周报', [a, b], false)).toMatchObject({ files: [b, a], auto: false })
  expect(matchReports('总结最新的周报', [a, b], false).auto).toBe(true)
  expect(matchReports('总结最新周报', [{ ...a, modified: 2 }, b], false).auto).toBe(false)
  expect(matchReports('总结周报', [b], true).auto).toBe(false)
  expect(matchReports('总结周报', [b], false).auto).toBe(true)
  for (const q of [
    'grep 支付',
    '  grep 总结',
    '列出包含总结的周报',
    '看看目录下有哪些文件',
    '搜索周报中的延期',
    '列出目录下的文件',
  ])
    expect(matchReports(q, [b], false).auto).toBe(false)
  expect(matchReports('总结第50周周报', [], false)).toMatchObject({ auto: false, unmatched: true })
})
