// Offline only. Rank by all retrieval signals, but check facts against original
// text. Aliases, labels, query groups and expected answers are not evidence.
const checks = [
  // Static notes alone cannot establish availability at the time of the question.
  [
    'live',
    /实时|还剩|剩余|(?:现在|今天|目前|今日|当前|此时).{0,10}(?:还有|可用|余量|库存|空闲|多少|是否开放|满了)/,
    null,
  ],
  [
    'amount',
    /多少钱|多少元|单价|价格(?:是|为)?多少|费用(?:是|为)?多少|价钱|报价/,
    /[0-9零一二三四五六七八九十百千万两]+\s*(元|块|角|美元|人民币)|免费|免收|[¥$]\s*\d/,
  ],
  ['billing', /收费标准|怎么收费|如何收费|怎么计费|定价方式/, /收费|计费|免费|价格|单价|按.+费|元|[¥$]/],
  [
    'duration',
    /多久|多长时间|(?:几|多少)(?:天|年|周|个月|小时|分钟|秒)(?!假)/,
    /[0-9零一二三四五六七八九十百千万两半每隔]+个?(?:天|年|周|月|小时|分钟|秒|日|季度|钟头)|时长|每隔|工作日/,
  ],
  ['color', /什么颜色|哪种颜色|啥颜色|什么色|配色|色号/, /色号|[红黄绿蓝黑白紫棕灰橙粉青金银]色|#[0-9a-f]{6}/i],
  [
    'dimensions',
    /多高|多宽|多长(?!时间)|多重|尺寸|身高|体重|重量限制|多大码/,
    /厘米|毫米|公斤|千克|米高|米宽|米长|尺寸|身高|体重|[0-9] *(mm|cm|kg|码)/i,
  ],
  [
    'location',
    /在哪|哪里|哪儿|何处|地址是|什么地方|哪个地方|几楼/,
    /在|到|去|找|放|地址|位置|旁|附近|楼|室|路|街|站|柜|盘|目录|文件夹|系统|网站|平台|入口|酒店|宾馆|民宿|餐厅/,
  ],
  [
    'count',
    /(?:几|多少)(?:个(?!月)|位|本|首|张|台|人|次|条|只|件|份|名)/,
    /[0-9零一二三四五六七八九十百千万两半]+ *(个|位|本|首|张|台|人|次|条|只|件|份|名)|不限|若干/,
  ],
]
const words = new Intl.Segmenter('zh', { granularity: 'word' })
// Requests for a specific attribute or capability need support for the
// attribute, even if the subject is an exact match.
function attribute(query) {
  const feature = query.match(/(?:能不能|能否|可不可以|是否支持|支持不支持|可以不可以)(.+)/u)?.[1]
  if (feature) {
    const terms = Array.from(words.segment(feature)).filter((w) => w.isWordLike && w.segment.length >= 2)
    return terms.at(-1)?.segment
  }
  const noun = query.match(/的([\p{Script=Han}]{2,6})(?:怎样|怎么样|如何|是多少|有多少|多少|在哪|是什么)/u)?.[1]
  if (
    !noun ||
    /流程|步骤|方法|习惯|偏好|要求|安排|规则|时间|地点|位置|地址|颜色|价格|费用|方式|标准|规定|用途|内容/.test(noun)
  )
    return
  return Array.from(words.segment(noun)).at(-1)?.segment
}
export function evidence(query, text) {
  const q = query.normalize('NFKC').trim()
  const source = text.normalize('NFKC')
  // A leading time/person question can describe a quantity without asking for it.
  const background = /(?:什么时候|何时|几点|谁来|找谁|跟谁|向谁)[^，。？！,?!]*(?:多少|几)/.test(q)
  for (const [kind, ask, support] of checks) {
    if (background && (kind === 'amount' || kind === 'duration' || kind === 'count')) continue
    if (ask.test(q) && !support?.test(source)) return kind
  }
  const unit = q.match(/每(公斤|千克|小时|分钟|公里|平方米|天|件|次)/)?.[1]
  if (unit && /费|钱|价|元/.test(q) && !source.includes(unit)) return 'unit'
  const term = attribute(q)
  if (term?.length >= 2 && !source.includes(term)) return 'attribute'
  return null
}
export function filterSuggestions(items, query, ranked) {
  const original = new Map(items.map((item) => [item.id, item]))
  return ranked.flatMap((hit) => {
    const item = original.get(hit.id)
    return item && item.version === hit.version && !evidence(query, item.text) ? [item] : []
  })
}
