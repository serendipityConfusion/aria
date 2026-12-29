// Offline only. Rank by all retrieval signals, but check facts against original
// text. Aliases, labels, query groups and expected answers are not evidence.
const amount = /[0-9零一二三四五六七八九十百千万两]+\s*(?:元|块(?:钱|(?=\s|$))|角钱|美元|人民币)|免费|免收|[¥$]\s*\d/
const lengthValue = /[0-9零一二三四五六七八九十百千万两半]\s*(?:厘米|毫米|米|公分|cm|mm|m\b)/i
const checks = [
  ['clock', /几点(?!建议|意见|要求)/, /[0-9零一二三四五六七八九十两](?:点|时(?!间|长)|:\d{2})|正午|午夜/],
  [
    'weight',
    /多重|重量|体重|(?:几|多少)(?:公斤|千克|斤|吨)/,
    /[0-9零一二三四五六七八九十百千万两半]\s*(?:公斤|千克|斤|吨|kg|克)/i,
  ],
  ['dimensions', /多高|多宽|多长(?!时间)|尺寸|身高|多厚|(?:几|多少)(?:厘米|毫米|米)/, lengthValue],
  ['size', /多大码|几码/, /\d+\s*码|[SML]码/i],
  ['age', /几岁|多少岁|年龄多大/, /[0-9零一二三四五六七八九十百两]岁|年龄不限/],
  [
    'material',
    /什么材质|哪种材料|什么材料/,
    /材质(?:为|是|:)(?!待定|未知|不详)\S|木质|塑料|不锈钢|合金|纯棉|涤纶|玻璃|陶瓷/,
  ],
  [
    'duration',
    /多久|多长时间|(?:几|多少)(?:天|年|周|个月|小时|分钟|秒)(?!假)/,
    /[0-9零一二三四五六七八九十百千万两半每隔]+个?(?:天|年|周|月|小时|分钟|秒|日|季度|钟头)|工作日/,
  ],
  ['color', /什么颜色|哪种颜色|啥颜色|什么色|配色|色号/, /色号|[红黄绿蓝黑白紫棕灰橙粉青金银]色|#[0-9a-f]{6}/i],
  [
    'location',
    /在哪|哪里|哪儿|何处|地址是|什么地方|哪个地方|几楼/,
    /从[^\s,。]{2,20}(?:出发|启程|上车|发车|起飞)|(?<!现)在|到|去|找|放|地址|位置|旁|附近|楼|室|路|街|站|柜|盘|目录|文件夹|系统|网站|平台|入口|酒店|宾馆|民宿|餐厅/,
  ],
]
const boundary = /[。!?;,、\n]+/
// Recognize the grammatical slot first. A Han character after 多少 can
// also start a noun, so only infer unfamiliar classifiers with numeric evidence.
const countQuestion =
  /(?:(?<![哪这那前后每第])几|多少)\s*(?!个月|块钱|小时|分钟|公斤|千克|公里|厘米|毫米|平方米)(个人|\p{Script=Han})/gu
const classifiers = new Set([
  '个人',
  ...'个位名人本首张台次条只件份',
  ...'箱袋盒包瓶罐桶杯碗盘盆壶筐篮捆束卷摞叠批',
  ...'双对副套组排列辆艘架间栋座家所门场节堂趟段页册篇封项种类',
  ...'把支枝朵棵株颗粒枚根块片盏顶床幅部款匹头尾羽',
])
const numeral = '[0-9零一二三四五六七八九十百千万两半]'
function countPattern(unit) {
  if (/人|位|名/.test(unit)) return '(?:个人|位|人|名)'
  return unit === '个' ? '个(?!\\s*月)' : unit
}
function counts(question, source) {
  return Array.from(question.matchAll(countQuestion)).filter(([, unit]) => {
    if (classifiers.has(unit)) return true
    if (/[年月日天周点时分秒号楼岁度元钱米斤吨克何]/.test(unit)) return false
    return new RegExp(numeral + '\\s*' + unit).test(source)
  })
}
const bases = /(?:每|一|按|\/)\s*(公斤|千克|小时|分钟|公里|平方米|天|日|件|次|斤)/
const rateUnit = (text) => text.match(bases)?.[1].replace('日', '天').replace('千克', '公斤')

// A shared specific term in another clause is a reason to distrust a value.
// Do not require verbatim subjects for paraphrases with no lexical overlap.
function localSources(question, clauses) {
  if (clauses.length === 1) return clauses
  // Separate the subject from the requested measure before matching. A unit or
  // predicate repeated beside a value is not evidence that it belongs to the subject.
  const subject = question
    .replace(bases, ' ')
    .replace(/(?:多少|几)(?:公斤|千克|小时|分钟|厘米|毫米|米|元|钱)?/g, ' ')
    .replace(/每.|怎么|什么|请问|需要|收费|价格|费用|租金|单价|限[高宽长重]|颜色|材质|多久|多[高宽长重厚]/g, ' ')
    .replace(/[的是有要能]/g, ' ')
  const terms = Array.from(subject.matchAll(/(?=(\p{Script=Han}{2}))/gu), (m) => m[1])
  // Resolve a shared suffix (e.g. multiple ticket types) using preceding modifiers.
  let candidates = clauses
  for (const term of terms.reverse()) {
    const matched = candidates.filter((c) => c.includes(term))
    if (matched.length) candidates = matched
    if (candidates.length === 1) break
  }
  return candidates
}
const shift = /(?:早|中|晚|夜|白|日|前夜|后夜|上午|下午|通宵|[A-Z])班/gi
const conjunction = /以及|还有|另外|和|与|及|、/
const countBoundary = /[。!?;,\n]+|而|但|则由/
function countSources(question, source, count) {
  const requested = question.match(shift)?.[0]?.toUpperCase()
  const scopes = source.toUpperCase().split(countBoundary)
  const parts = []
  for (const scope of scopes) {
    if (requested && !scope.includes(requested)) continue
    const list = scope.split(conjunction)

    // Distributive quantities belong to every member. A combined total
    // cannot establish an individual count.
    if (list.length > 1 && /各|分别|均/.test(list.at(-1))) {
      parts.push(scope)
      continue
    }
    if (list.length > 1 && /共|合计/.test(scope)) {
      if (/共|合计/.test(question)) parts.push(scope)
      continue
    }
    let activeShift = ''
    for (const part of list) {
      if (!requested) {
        parts.push(part)
        continue
      }
      // Adjacent shifts may have no punctuation. Retain a leading role
      // and let subsequent list entries inherit the most recent shift.
      const shifts = Array.from(part.matchAll(shift))
      if (!shifts.length && activeShift === requested) parts.push(part)
      for (const [i, match] of shifts.entries()) {
        activeShift = match[0]
        if (activeShift === requested) parts.push(part.slice(i ? match.index : 0, shifts[i + 1]?.index))
      }
    }
  }
  // A role can be implicit in a parallel schedule ("司机早班两人，晚班三人").
  // An explicitly different role after the classifier overrides that inheritance.
  if (requested && /名|位|个/.test(count[1])) {
    const role = question
      .slice(count.index + count[0].length)
      .replace(/(?:在岗|上班|值班|当班|到岗|执勤|出勤|呢|啊)+$/, '')
      .match(/^[\p{Script=Han}]{2,}/u)?.[0]
    if (role) {
      if (!source.includes(role)) return []
      const implicit = /^(?:有|需|安排|共计)?\s*[0-9零一二三四五六七八九十百两]+(?:人|名|位)\s*$/
      return parts.filter((part) => part.includes(role) || implicit.test(part.split(requested)[1] ?? ''))
    }
  }
  const subject = question.slice(0, count.index) + ' ' + question.slice(count.index + count[0].length)
  return localSources(subject, parts)
}
function quantity(question, clauses, source) {
  const price = /多少钱|多少元|单价|价格(?:是|为)?多少|费用(?:是|为)?多少|价钱|报价/.test(question)
  const billing = /收费标准|怎么收费|如何收费|怎么计费|定价方式/.test(question)
  if (price || billing) {
    const unit = rateUnit(question)
    const supported = localSources(question, clauses).filter(
      (c) => amount.test(c) || (!price && /按.+费|计费|收费标准/.test(c)),
    )
    if (!supported.length) return price ? 'amount' : 'billing'
    if (unit && !supported.some((c) => rateUnit(c) === unit)) return 'unit'
  }
  // Enumeration asks for names, not just a total. Look for a list, including
  // unnumbered coordinated items, without converting 哪几 into a count.
  if (/哪几/.test(question) && !/、|[^\s,]和[^\s,]|以及|与|》\s*《|[^,]+,[^,]+,/.test(source)) return 'enumeration'
  const matches = counts(question, source)
  if (!matches.length) return
  const parts = matches.length > 1 ? question.split(conjunction) : [question]
  for (const part of parts) {
    for (const count of parts.length === 1 ? matches : counts(part, source)) {
      const unit = countPattern(count[1])
      const value = new RegExp('(?:' + numeral + '|若干)\\s*' + unit + '|数量不限|不限量')
      // Two requests with the same classifier must not reuse the only object.
      const noun = parts.length > 1 && part.slice(count.index + count[0].length).match(/^\p{Script=Han}{2}/u)?.[0]
      if (!countSources(part, source, count).some((c) => (!noun || c.includes(noun)) && value.test(c))) return 'count'
    }
  }
}
// Keep the whole capability: tokenizers can split short compounds into
// single characters, or reduce two distinct features to their shared suffix.
function capability(question) {
  const match = question.match(
    /(?:能不能|能否|可以不可以|可不可以|支持不支持|是否支持|支持(?=.+[吗么]$)|(?:能|可以)(?=\p{Script=Han}{2,3}[吗么]$))(.+)/u,
  )
  if (!match) return
  const feature = match[1]
    .trim()
    .replace(/(?:吗|呢|么)$/, '')
    .replace(/(?:功能|特性)$/, '')
    .trim()
  if (feature) return { subject: question.slice(0, match.index), feature }
}
const compact = (text) => text.toLowerCase().replace(/\s+/g, '')
const phone = /电话|手机号|联系号码|热线|座机/
const dial =
  /(?:电话|手机(?:号)?|联系号码|热线|座机|致电|拨打)(?:号码|是|为|请拨打|拨打)?[\s:(]*\+?\d(?:[\s()-]*\d){4,14}(?!\d)/
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const axes = [
  [/长度|多长(?!时间)/, /长(?!期)/],
  [/高度|身高|多高/, /高|离地/],
  [/宽度|多宽/, /宽/],
  [/厚度|多厚/, /厚/],
]
function missingAttribute(question, source, clauses) {
  const request = capability(question)
  if (request) {
    const { subject, feature } = request
    const candidates = localSources(subject, clauses)
    if (candidates.some((c) => compact(c).includes(compact(feature)))) return null
    // An explicit personal-use restriction answers a request to share access.
    if (
      /^(?:转借|外借|借给别人|借给他人|他人使用|给别人用)$/.test(feature) &&
      candidates.some((c) => /(?:仅限|只限|限于|仅供|只能由)本人(?:使用|享用|持有|$)/.test(c))
    )
      return null
    return 'attribute'
  }
  if (/(?:什么|哪个|哪种)(?:品牌|牌子)|(?:品牌|牌子)是/.test(question)) {
    const candidates = localSources(question.replace(/品牌|牌子/g, ''), clauses)
    const named = candidates.some((c) => {
      const value = c.split(/品牌|牌子/)[1]?.replace(/^\s*(?:为|是|:)?\s*/, '')
      return (
        (value && !/^(?:待定|未知|不详|未定)/.test(value) && /^[\p{L}\d]{2,}/u.test(value)) ||
        /[\p{L}\d]{2,}牌的/u.test(c)
      )
    })
    return named ? null : 'brand'
  }
  if (phone.test(question) && /多少|什么|几号|号码|给我|查一下/.test(question)) {
    const candidates = localSources(question.replace(/咨询电话|联系电话|电话|手机号|联系号码|热线|座机/g, ''), clauses)
    return candidates.some((c) => dial.test(c)) ? null : 'phone'
  }
  for (const [ask, label] of axes) {
    if (!ask.test(question)) continue
    const candidates = localSources(question.replace(ask, ''), clauses)
    const supported = candidates.some((c) =>
      c.split(/以及|和|与|但|而/).some((part) => label.test(part) && lengthValue.test(part)),
    )
    if (!supported) return 'dimensions'
  }
  if (axes.some(([ask]) => ask.test(question))) return null
  // In "X 的 Y 有哪些", X alone cannot substantiate a list of Y.
  const listed = question.match(/的([\p{Script=Han}A-Za-z0-9-]{2,16}?)(?:有哪些|包括哪些|有什么|有哪几种)/u)?.[1]
  if (listed) {
    const topic = listed.replace(/(?:方式|方法|类型|种类|选项|功能|规则)$/, '')
    if (topic.length >= 2 && !compact(source).includes(compact(topic))) return 'attribute'
  }
  // Match the earliest question suffix so 是 is not swallowed by the noun.
  const noun = question.match(/的([\p{Script=Han}]{2,6}?)(?:怎么样|怎样|如何|是多少|有多少|多少|在哪|是什么)/u)?.[1]
  if (
    !noun ||
    /流程|步骤|方法|习惯|偏好|要求|安排|规则|时间|地点|位置|地址|颜色|价格|费用|方式|标准|规定|用途|内容/.test(noun)
  )
    return null
  const term = Array.from(words.segment(noun)).at(-1)?.segment
  return term?.length >= 2 && !source.includes(term) ? 'attribute' : null
}
export function evidence(query, text) {
  const q = query.normalize('NFKC').trim()
  const source = text.normalize('NFKC')
  if (/实时|还剩|剩余|(?:现在|今天|目前|今日|当前|此时).{0,10}(?:还有|可用|余量|库存|空闲|多少|是否开放|满了)/.test(q))
    return 'live'
  const clauses = source.split(boundary).filter(Boolean)
  for (const question of q.split(boundary)) {
    // A subordinate quantity in a scheduling question is background.
    const background = /(?:什么时候|何时|几点|谁来|找谁|跟谁|向谁).*(?:核实|核对|确认|查明|统计).*(?:多少|几)/.test(
      question,
    )
    if (!background) {
      const missing = quantity(question, clauses, source)
      if (missing) return missing
    }
    for (const [kind, ask, support] of checks) {
      if (background && kind === 'duration') continue
      if (!ask.test(question)) continue
      const candidates = kind === 'location' ? clauses : localSources(question, clauses)
      if (!candidates.some((c) => support.test(c))) return kind
    }
    const missing = missingAttribute(question, source, clauses)
    if (missing) return missing
  }
  return null
}
export function filterSuggestions(items, query, ranked) {
  // Ambiguous originals cannot verify a hit. A stale hit must not hide a later valid version.
  const original = new Map()
  for (const item of items) original.set(item.id, original.has(item.id) ? null : item)
  return ranked.flatMap((hit) => {
    const item = original.get(hit.id)
    if (!item || item.version !== hit.version) return []
    original.delete(hit.id)
    return evidence(query, item.text) ? [] : [item]
  })
}
