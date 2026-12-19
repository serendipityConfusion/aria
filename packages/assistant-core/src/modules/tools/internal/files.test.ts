import { expect, test } from 'vitest'
import { fileSearch, wantsFileSelection } from './files.js'
test('通用检索按文件名、扩展名、关键词查找，不套用周次或假设后缀', () => {
  for (const [query, keyword, mode, extension] of [
    ['grep 第 50 周', '第 50 周', 'any', ''],
    ['grep a.b[1]', 'a.b[1]', 'any', ''],
    ['find *.PDF', '', 'name', 'pdf'],
    ['find 合同', '合同', 'name', ''],
    ['列出目录下的文件', '', 'name', ''],
    ['列出所有 PDF 文件', '', 'name', 'pdf'],
    ['查找目录里的 .txt 文件', '', 'name', 'txt'],
    ['找一下文件名包含「设计」的文件', '设计', 'name', ''],
    ['帮我找一下季度预算.xlsx', '季度预算.xlsx', 'name', ''],
    ['查找包含登录失败的日志文件', '登录失败', 'any', 'log'],
    ['搜索文件 退款', '退款', 'any', ''],
    ['在目录下搜索 API', 'API', 'any', ''],
    ['查找包含「延期」的文件', '延期', 'any', ''],
    ['查找 README', 'README', 'name', ''],
    ['搜索包含报错的 json 文件', '报错', 'any', 'json'],
    ['查找名为周报的文件', '周报', 'name', ''],
    ['查找文件名包含发票的 PDF 文件', '发票', 'name', 'pdf'],
  ] as const)
    expect(fileSearch(query), query).toEqual({ keyword, mode, extension })
  for (const q of [
    '不要搜索文件',
    '如何查找文件',
    '总结第50周周报',
    '写个脚本列出所有文件',
    'grep',
    'grep a\nb',
    'grep ' + '长'.repeat(129),
    '查找周报',
    '读取文件 数据.txt',
    '伦敦时间',
    '帮我查找天气预报',
  ])
    expect(fileSearch(q), q).toBeNull()
})
test.each([
  ['帮我在目录里找一下关于合同的文件', '合同', 'any', ''],
  ['目录下有哪些文件？', '', 'name', ''],
  ['看看目录下有哪些文件', '', 'name', ''],
  ['搜索文件内容包含 XX', 'XX', 'any', ''],
  ['帮我找一下所有txt文件', '', 'name', 'txt'],
  ['查找所有日志文件', '', 'name', 'log'],
  ['列出文件夹下的所有文件', '', 'name', ''],
  ['查找文件名为周报.xlsx的文件', '周报.xlsx', 'name', ''],
  ['帮我找一下周报.xlsx', '周报.xlsx', 'name', ''],
  ['查找包含周报的文件', '周报', 'any', ''],
  ['列出所有的 JSON 文件', '', 'name', 'json'],
  ['帮我查找 src/utils.ts', 'src/utils.ts', 'name', ''],
  ['在目录中搜索包含 API 的文件', 'API', 'any', ''],
  ['查找文件名为 README 的文件', 'README', 'name', ''],
  ['grep -n', '-n', 'any', ''],
])('检索提取 %s', (q, keyword, mode, extension) => {
  expect(fileSearch(q)).toEqual({ keyword, mode, extension })
})
test.each([
  '帮我看看 2026 年伦敦时间',
  '列出周报目录里的文件',
  '查找 2026 年的天气',
  '帮我写封信介绍查找文件的方法',
  '搜索 GPT 5 的用法',
  '看看今天有哪些会议',
  'grep ""',
  '查找周报目录里的文件',
])('不触发通用文件检索 %s', (q) => {
  expect(fileSearch(q)).toBeNull()
})

test.each([
  ['查找文件名中包含合同的文件', '合同', 'name', ''],
  ['找一下文件名带有预算的 xlsx 文件', '预算', 'name', 'xlsx'],
  ['帮我查一下目录下的所有文件', '', 'name', ''],
  ['搜索文件名包含 API 的 ts 文件', 'API', 'name', 'ts'],
  ['搜索文件名包含 API 的文件', 'API', 'name', ''],
  ['查找包含 error 的日志', 'error', 'any', 'log'],
  ['列出目录中的所有日志', '', 'name', 'log'],
  ['查找文件名为「日志」的文件', '日志', 'name', ''],
  ['查找文件名为「全部」的文件', '全部', 'name', ''],
  ['看看目录下都有什么文件', '', 'name', ''],
  ['查找目录下文件名包含 test 的 .js 文件', 'test', 'name', 'js'],
  ['查找所有包含 abc 的文件', 'abc', 'any', ''],
  ['查找目录中的所有 .log 文件', '', 'name', 'log'],
  ['查找中文文件', '中文', 'any', ''],
  ['按文件名搜索 中国', '中国', 'name', ''],
  ['查找中国地图.png', '中国地图.png', 'name', ''],
  ['按文件名搜索 合同', '合同', 'name', ''],
])('区分按文件名查找、列举和正文检索 %s', (q, keyword, mode, extension) => {
  expect(fileSearch(q)).toEqual({ keyword, mode, extension })
})

test.each([
  ['帮我搜索包含退款的文件，然后总结原因', '退款', '', true],
  ['查找包含退款的 ts 文件，并对比实现', '退款', 'ts', true],
  ['搜索包含退款的文件，只要文件名', '退款', '', false],
  ['搜索包含退款的文件，不要自动读取正文', '退款', '', false],
  ['检索包含优惠的文件，只返回路径', '优惠', '', false],
  ['列出所有日志文件并总结错误', '', 'log', true],
  ['帮我总结目录下包含「退款」的文件', '退款', '', true],
  ['对比目录下的两个 csv 文件', '', 'csv', true],
  ['查找目录里的 json 文件', '', 'json', true],
  ['请总结目录里的文件', '', '', true],
  ['查找当前目录中的所有文件', '', '', false],
  ['find *.txt', '', 'txt', true],
  ['find *', '', '', false],
  ['grep 不要读', '不要读', '', true],
])('区分检索条件和后续请求 %s', (q, keyword, extension, select) => {
  const f = fileSearch(q)
  expect(f).toMatchObject({ keyword, extension })
  expect(wantsFileSelection(q, f!)).toBe(select)
})

test.each([
  ['当前已经授权目录了，获取总的文件数量', ''],
  ['这个目录一共有多少个文件？', ''],
  ['这几个目录的文件总数是多少', ''],
  ['统计一下当前目录的文件数', ''],
  ['帮我看看文件夹下有几个文件', ''],
  ['现在有多少份 PDF 文件？', 'pdf'],
  ['统计一下 .md 文件数量', 'md'],
  ['count *', ''],
  ['文件一共有多少个', ''],
  ['文件总共有多少？', ''],
  ['统计一下所有 PDF 格式的文件', 'pdf'],
  ['在授权目录及子目录中共有多少个文件', ''],
  ['count *.TXT', 'txt'],
])('只计数，不触发选读 %s', (q, extension) => {
  const f = fileSearch(q)!
  expect(f).toEqual({ extension, mode: 'count', keyword: '' })
  expect(wantsFileSelection(q, f)).toBe(false)
})
test.each([
  '不要统计文件数量',
  '怎么统计文件总数',
  '帮我写个脚本统计文件数量',
  '统计有多少个文件夹',
  'grep 文件总数',
  '查找文件名包含文件总数的文件',
  '统计文件内容有多少行',
  '统计一下文件大小',
  '不统计文件数量',
  '文件数量级',
  '按目录分别统计文件总数',
  '统计包含合同的文件',
  '统计几个文件夹',
  '统计 .pdf 和 .txt 文件数量',
  '统计一下昨天的文件数',
  '统计图片文件',
  '文件名含有工单的文件总数',
])('不触发计数 %s', (q) => expect(fileSearch(q)?.mode).not.toBe('count'))
