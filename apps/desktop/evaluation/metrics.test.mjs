import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { measure, rankStats, validateHoldout, scanThresholds } from './metrics.mjs'

const cases = [
  { text: '周报交给谁', expected: ['a', 'b'], group: 'literal' },
  { text: '火星天气如何', expected: [], group: 'none' },
  { text: '工作小结发给哪位', expected: ['b'], group: 'paraphrase' },
]

test('multiple acceptable IDs, false displays and rank four misses count separately', () => {
  const out = measure(cases, () => ['a', 'c', 'd', 'b'])
  assert.deepEqual([out.positives, out.hits, out.negatives, out.falseShows], [2, 1, 1, 1])
  assert.deepEqual(out.groups.literal, { total: 1, hits: 1 })
  assert.deepEqual(out.groups.paraphrase, { total: 1, hits: 0 })
  assert.deepEqual(out.groups.none, { total: 1, falseShows: 1 })
})

test('rank receives original indices and empty results are silent', () => {
  const out = measure(cases, (_, i) => (i === 2 ? ['b'] : []))
  assert.deepEqual([out.groups.paraphrase.hits, out.falseShows], [1, 0])
})

test('rank diagnostics distinguish withheld results from poor ordering', () => {
  const out = rankStats(
    cases,
    () => ['a', 'c', 'd', 'b'],
    () => ['c'],
  )
  assert.deepEqual(out.literal, {
    total: 1,
    top1: 1,
    top3: 1,
    top5: 1,
    top10: 1,
    fourthToTenth: 0,
    beyondTen: 0,
    filtered: 1,
    shown: 0,
  })
  assert.equal(out.paraphrase.fourthToTenth, 1)
})

test('reject holdout data overlapping development questions or targets', () => {
  const items = [
    { id: 'a', text: '周报要给经理' },
    { id: 'b', text: '部门主管收周报' },
  ]
  const data = { items, cases }
  const dev = {
    items: [{ id: 'dev', text: '归档的号码' }],
    cases: [{ text: '请问票号', expected: ['dev'], group: 'literal' }],
  }
  assert.doesNotThrow(() => validateHoldout(data, dev))
  for (const bad of [
    { items: [items[0]] },
    { items: [...items, { id: 'd', text: '归档的号码。' }] },
    { items: [...items, { id: 'dev', text: '别的内容' }] },
    { cases: [...cases, { ...cases[0], text: '请问 票号？' }] },
    { cases: [...cases, cases[1]] },
    { cases: [{ ...cases[0], group: 'none' }] },
  ])
    assert.throws(() => validateHoldout({ ...data, ...bad }, dev))
})

test('threshold scan requires both sufficient recall and a low false display rate', () => {
  const rows = [
    { text: '直接', expected: ['a'], group: 'literal' },
    { text: '改写', expected: ['a'], group: 'paraphrase' },
    ...Array.from({ length: 10 }, (_, i) => ({ text: '无关' + i, expected: [], group: 'none' })),
  ]
  const sweep = scanThresholds(rows, (text, index, t) => (index < 2 || t < 0.5 ? ['a'] : []))
  assert.equal(sweep.length, 21)
  assert.deepEqual(
    sweep.map((s) => s.threshold),
    Array.from({ length: 21 }, (_, i) => i / 20),
  )
  assert.equal(sweep[9].passed, false)
  assert.equal(sweep[10].passed, true)
  for (const subset of [[], rows.slice(0, 2), rows.slice(1), rows.slice(2)])
    assert.equal(
      scanThresholds(subset, () => []).some((s) => s.passed),
      false,
    )
})

test('holdout command suppresses case details on success and malformed JSON, refuses repository paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aria-test-'))
  const path = join(dir, 'sample.json')
  const run = (file) =>
    spawnSync(process.execPath, ['run.mjs', '--lexical', '--holdout', file, '--misses', '--ranks'], {
      cwd: new URL('.', import.meta.url),
      encoding: 'utf8',
    })
  try {
    const data = {
      items: [{ id: 'private', text: '演示的音量调到一半' }],
      cases: [{ text: 'PRIVATE_TEST 声音开多大', expected: ['private'], group: 'paraphrase' }],
    }
    writeFileSync(path, JSON.stringify(data))
    const good = run(path)
    assert.equal(good.status, 0)
    assert.match(good.stdout, /样本不足/)
    assert.doesNotMatch(good.stdout + good.stderr, /PRIVATE_TEST|音量/)
    writeFileSync(path, '{"PRIVATE_TEST":')
    const malformed = run(path)
    assert.notEqual(malformed.status, 0)
    assert.doesNotMatch(malformed.stderr, /PRIVATE_TEST/)
    const inside = run('recall.mjs')
    assert.notEqual(inside.status, 0)
    assert.match(inside.stderr, /仓库外/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('合成标注按资料快照和版本隔离，撤销、待办、完成和取消不会产生输入框建议', async () => {
  const { annotated } = await import('./annotations.mjs')
  const { items } = await import('./recall.mjs')
  const { createMemorySearch } = await import('@aria/contracts/retrieval')
  const service = createMemorySearch('draft', [annotated(items)])
  const query = '查询每周汇报'
  const item = items[0]
  assert.deepEqual(await service.search(items, query), [item])
  assert.deepEqual(await service.search(items, query, { exclude: [item.id] }), [])
  for (const delta of [{ done: true }, { kind: 'todo' }, { version: 'edited' }]) {
    assert.deepEqual(await service.search([{ ...item, ...delta }], query), [])
  }
  assert.throws(() => annotated(items.map((row) => ({ ...row, text: 'changed' }))), /合成资料版本已变化/)
  await assert.rejects(service.search(items, query, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('别名扩展只生成离线副本，原始正文与版本不变', async () => {
  const { expanded } = await import('./annotations.mjs')
  const { items } = await import('./recall.mjs')
  const before = structuredClone(items)
  const copies = expanded(items)
  assert.deepEqual(items, before)
  for (const [i, copy] of copies.entries()) {
    assert(copy.text.startsWith(items[i].text + ' '))
    assert.deepEqual({ ...copy, text: items[i].text }, items[i])
  }
  assert.throws(() => expanded([...items].reverse()), /合成资料版本已变化/)
})

test('迁移集冻结资料及题目，检测别名冲突、错误版本和跨资料复用', async () => {
  const { synthetic } = await import('./synthetic.mjs')
  const { annotated, expanded } = await import('./annotations.mjs')
  const { createMemorySearch } = await import('@aria/contracts/retrieval')
  const { items, cases } = synthetic(true)
  assert.equal(items.length, 25)
  assert.equal(cases.length, 70)
  const changed = structuredClone(items)
  changed[0].text += 'new'
  assert.throws(() => expanded(changed), /合成资料版本已变化/)
  const lookup = createMemorySearch('draft', [annotated(items, ['aliases'])])
  const hits = await lookup.search(items, '查找乐器维护')
  assert.deepEqual(hits.map((i) => i.id).sort(), ['transfer-piano', 'transfer-violin'])
  const blocked = hits[0].id
  assert.deepEqual(await lookup.search(items, '查找乐器维护', { exclude: [blocked] }), [hits[1]])
  assert.deepEqual(await lookup.search([{ ...hits[0], version: 'other' }], '查找乐器维护'), [])
  assert.deepEqual(await lookup.search(synthetic(false).items, '查找乐器维护'), [])
})

test('首位、额外建议和两类误展示独立计数，迁移集固定阈值不扫描', async () => {
  const { evaluate } = await import('./synthetic.mjs')
  const { scoreThreshold } = await import('./metrics.mjs')
  const rows = [...cases.slice(0, 1), cases[2], { ...cases[1], near: true }, { ...cases[1], near: false }]
  const ranks = [['x', 'a'], ['b'], ['x'], []]
  const stats = evaluate(rows, ranks)
  assert.equal(stats.hits, 2)
  assert.equal(stats.top1, 1)
  assert.equal(stats.extraSuggestions, 1)
  assert.deepEqual(stats.negativeBreakdown, { near: 1, unrelated: 0 })
  const thresholds = []
  const result = scoreThreshold(
    rows,
    (_, i, t) => {
      thresholds.push(t)
      return ranks[i]
    },
    1,
  )
  assert.deepEqual(thresholds, [1, 1, 1, 1])
  assert.equal(result.passed, false)
})

test('同主题对照：仅保留能提供所问属性的原文', async () => {
  const { filterSuggestions } = await import('./evidence.mjs')
  for (const [query, yes, no] of [
    ['租用录音棚多少钱？', '录音棚租金为每场３００元。', '录音棚按场次收费。'],
    ['请问展厅怎么收费？', '展厅按面积收费。', '展厅在西楼。'],
    ['快船航程要多久？', '快船航程约两小时。', '快船从东码头出发。'],
    ['展会的标志是什么颜色？', '展会标志为深蓝色。', '展会标志是一个圆环。'],
    ['这个桌子多高？', '桌面离地80cm。', '桌面是木质的。'],
    ['借书处在哪里？', '借书处在北楼。', '借书处需要出示证件。'],
    ['每次能带几位同行者？', '每人可带两位同行者。', '同行者需实名登记。'],
    ['这款音箱是否支持蓝牙？', '这款音箱不支持蓝牙。', '音箱支持有线连接。'],
    ['租车每小时收费多少元？', '租车每小时20元。', '租车每天100元。'],
  ]) {
    const items = [no, yes].map((text, id) => ({ id, version: 'v1', text }))
    assert.deepEqual(filterSuggestions(items, query, items), [items[1]], query)
  }
})
test('实时查询不依赖旧库存，背景金额、无明确属性和正常偏好不误拦', async () => {
  const { evidence } = await import('./evidence.mjs')
  assert.equal(evidence('现在还有多少库存？', '上月结存时还剩50件库存。'), 'live')
  assert.equal(evidence('什么时候核实差旅花了多少钱？', '周三对账。'), null)
  assert.equal(evidence('几点集合，票价多少钱？', '早上八点集合。'), 'amount')
  assert.equal(evidence('我喜欢的出行方式是什么？', '出门通常骑车。'), null)
  assert.equal(evidence('帮忙整理兴趣爱好', '周六喜欢跳舞。'), null)
})
test('别名、伪造内容和旧版本不能补足事实，返回原文并保留顺序', async () => {
  const { filterSuggestions } = await import('./evidence.mjs')
  const items = ['按人收费', '票价五元', '票价十元'].map((text, id) => ({ id, version: 'v1', text }))
  const ranked = [{ ...items[0], text: '票价一元' }, items[2], { ...items[1], version: 'old' }, items[1]]
  assert.deepEqual(filterSuggestions(items, '票价多少钱？', ranked), [items[2], items[1]])
})

test('误展示按无答案题计数，候选减少不等同于整题消除，正例损失单独计数', async () => {
  const { compareEvidence } = await import('./synthetic.mjs')
  const items = ['按时计费', '每小时50元'].map((text, i) => ({ id: String(i), version: 'v1', text }))
  const rows = [
    { text: '需要多少钱？', group: 'literal', expected: ['0'] },
    { text: '需要多少钱？', group: 'paraphrase', expected: ['1'] },
    { text: '需要多少钱？', group: 'none', expected: [] },
    { text: '现在还剩多少名额？', group: 'none', expected: [] },
  ]
  const result = compareEvidence(
    items,
    rows,
    rows.map(() => items),
  )
  assert.equal(result.lost, 1)
  assert.equal(result.suppressed, 1)
  assert.equal(result.falseShows, 1)
  assert.equal(result.hits, 1)
  assert.equal(result.passed, false)
})

test('数值必须对应所问对象、计量单位和时间类型', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [query, yes, no] of [
    ['儿童门票多少钱？', '儿童门票十块，成人门票待定。', '成人门票40元，儿童门票需登记。'],
    ['展位每平方米多少钱？', '展位80元/平方米。', '展位80元/小时。'],
    ['行李每公斤多少钱？', '行李每千克5元。', '行李每斤5元。'],
    ['场馆门票多少钱？', '场馆停车需预约，门票20元。', '场馆停车20元，门票需预约。'],
    ['仓库有几台叉车？', '仓库有三台叉车。', '仓库有六个人。'],
    ['展会怎么收费？', '展会按天计费。', '展会分三个单元。'],
    ['快艇几点靠岸？', '快艇17:30靠岸。', '快艇航程两小时。'],
    ['库房有多高？', '库房高三米。', '库房限重三吨。'],
    ['包裹重多少斤？', '包裹重两公斤。', '包裹长60厘米。'],
    ['展车一天租金多少钱？', '展车每天租金200元。', '展车每小时50元。'],
    ['展车每小时多少钱？', '展车每小时50元。', '展车每天200元，每小时检查一次。'],
    ['几点开门，参观要多久？', '八点开门，参观要半小时。', '八点开门。'],
    ['展板是什么材质？', '展板材质为铝合金。', '展板为蓝色，材质待定。'],
    ['仓库能容纳几个人？', '仓库能容纳五人。', '仓库有五个货架。'],
  ]) {
    assert.equal(evidence(query, yes), null, query)
    assert.ok(evidence(query, no), query)
  }
})

test('重复候选只展示一次，原文 ID 冲突时跳过', async () => {
  const { filterSuggestions } = await import('./evidence.mjs')
  const item = { id: 'a', version: '1', text: '年费50元' }
  assert.deepEqual(filterSuggestions([item], '年费多少钱', [item, item]), [item])
  assert.deepEqual(filterSuggestions([item, { ...item, text: '年费80元' }], '年费多少钱', [item]), [])
})

test('并列数量只归属对应物品，保留共享数量和带修饰语的正例', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [query, yes, no] of [
    ['工具室有几台风扇？', '工具室有两台水泵和三台备用风扇。', '工具室有两台水泵和备用风扇。'],
    ['风扇有几台？', '风扇与水泵各两台。', '风扇与水泵共两台。'],
    ['储藏室有几张折椅？', '折椅三张以及桌子若干。', '折椅待补充以及三张桌子。'],
    ['维修包有几件雨衣？', '维修包有雨衣、雨裤各两件。', '维修包有雨衣、雨裤共两件。'],
    ['仓库有几台发电机？', '仓库有两台发电机和油桶。', '仓库有发电机和两台水泵。'],
  ]) {
    assert.equal(evidence(query, yes), null, yes)
    assert.equal(evidence(query, no), 'count', no)
  }
})
test('同一职位的数量需要对应班次，不能借用其他班次或其他职位', async () => {
  const { evidence } = await import('./evidence.mjs')
  assert.equal(evidence('晚班有几名司机值班？', '晚班安排两名司机。'), null)
  assert.equal(evidence('晚班有几名司机？', '早班司机两名，晚班保安三名。'), 'count')
  const query = '晚班有几名司机？'
  for (const text of [
    '晚班有三名保安。',
    '早班三名司机晚班待定。',
    '晚班有司机和三名保安。',
    '早班两名司机，晚班待定。',
    '早班两名司机。',
    '早班两名司机，晚班三名调度员。',
    '晚班待定而早班有两名司机。',
  ]) {
    assert.equal(evidence(query, text), 'count', text)
  }
  for (const text of [
    '早班待定，晚班有两位司机。',
    '晚班有一名调度员和三名司机。',
    '司机早班两人，晚班三人。',
    '早班和晚班各有两名司机。',
  ]) {
    assert.equal(evidence(query, text), null, text)
  }
})

test('量词按对象核对，支持常用类别、原文中的罕见量词及多项提问', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [q, yes, no] of [
    ['一周几次巡查？', '一周两次。', '巡查按需进行。'],
    ['有几瓶果汁和几瓶汽水？', '两瓶果汁与五瓶汽水。', '只有两瓶果汁。'],
    ['仓库有多少箱胶带？', '胶带３ 箱。', '胶带按卷发放。'],
    ['买了几瓶牛奶？', '买了两瓶牛奶。', '买了两箱牛奶。'],
    ['有几辆卡车？', '卡车共十辆。', '有五辆轿车和备用卡车。'],
    ['有几束鲜花？', '有一束鲜花。', '有一束干草和鲜花。'],
    ['库房有几锭银子？', '库房有八锭银子。', '库房有三锭金子和银子。'],
    ['咖啡有几杯，点心有几盒？', '咖啡三杯，点心一盒。', '咖啡三杯，点心另取。'],
    ['备了几把雨伞和几双鞋？', '备了两把雨伞和三双鞋。', '备了两把雨伞和鞋。'],
    ['有几套制服？', '制服数量不限。', '制服颜色不限。'],
    ['买了几个苹果？', '买了两个苹果。', '买了两个月的苹果。'],
  ]) {
    assert.equal(evidence(q, yes), null, q)
    assert.equal(evidence(q, no), 'count', q)
  }
})
test('数量核对不接管时间、地点、枚举、术语或普通名词', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [q, text] of [
    ['培训几个月？', '培训三个月。'],
    ['几何课怎么安排？', '周一上课。'],
    ['选哪几种面料？', '棉和麻。'],
    ['会议几点开始？', '九点开始。'],
    ['星期几开会？', '周五。'],
    ['办公室在几楼？', '在二楼。'],
    ['买了多少面粉？', '共买了两公斤。'],
    ['油费多少块钱？', '油费50元。'],
    ['这几本书放在哪？', '在书桌上。'],
  ])
    assert.equal(evidence(q, text), null, q)
})

test('枚举需要列出具体内容，不能只核对总数', async () => {
  const { evidence } = await import('./evidence.mjs')
  assert.equal(evidence('报销要带哪几份材料？', '报销需三份材料。'), 'enumeration')
  assert.equal(evidence('报销要带哪几份材料？', '报销带发票、申请表、合同。'), null)
})

test('能力核对保留短词与完整修饰语，明确否定也能回答问题', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [q, yes, no] of [
    ['图书证能否外借？', '图书证仅供本人使用。', '图书证仅限本人办理。'],
    ['平板是否支持手写？', '手机不支持手写，平板支持手写。', '手机支持手写，平板支持键盘。'],
    ['相机是否支持防抖？', '相机不支持防抖。', '相机支持连拍。'],
    ['平板支持无线充电吗？', '平板配备无线充电。', '平板仅支持有线充电。'],
    ['耳机是否支持降噪功能？', '耳机支持主动降噪。', '耳机有通话功能。'],
    ['路由器是否支持 Wi-Fi 6？', '路由器支持Wi-Fi 6。', '路由器支持Wi-Fi 5。'],
    ['硬盘能否热插拔？', '硬盘可热插拔。', '硬盘可更换。'],
  ]) {
    assert.equal(evidence(q, yes), null, q)
    assert.ok(evidence(q, no), q)
  }
})
test('尺寸要对应方向，联系方式要有可用的号码，地点支持从某处出发', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [q, yes, no] of [
    ['客服电话是多少？', '请拨打 400-123-4567。', '联系电话待定，编号12345678。'],
    ['桌面多宽？', '桌面宽度为90厘米。', '桌面宽度待确认但长度为90厘米。'],
    ['木板的宽度是多少？', '木板宽四十厘米。', '木板厚度为两厘米。'],
    ['货架多高？', '货架高2米。', '货架宽度1米，高度待定。'],
    ['纸箱的长度是多少？', '纸箱长70cm。', '纸箱的长度尚未测量。'],
    ['展馆的咨询电话是多少？', '展馆热线 010-12345678。', '展馆咨询电话尚未公布。'],
    ['维修站手机号多少？', '维修站手机 138 0000 0000。', '维修站工单号12345678。'],
    ['车队从哪里出发？', '车队从南广场出发。', '车队明早出发。'],
  ]) {
    assert.equal(evidence(q, yes), null, q)
    assert.ok(evidence(q, no), q)
  }
})

test('属性列举要求原文涉及所问属性，保留主题偏好与明确的否定', async () => {
  const { evidence } = await import('./evidence.mjs')
  assert.equal(evidence('相机的传输接口有哪些？', '相机的传输接口包括 USB-C。'), null)
  assert.equal(evidence('相机的传输接口有哪些？', '相机拍摄时关闭闪光灯。'), 'attribute')
  assert.equal(evidence('车票有哪些退改规则？', '车票只能改签一次。'), null)
  assert.equal(evidence('门锁的联网方式有哪些？', '门锁不支持联网。'), null)
  assert.equal(evidence('门锁的联网方式有哪些？', '门锁用钥匙打开。'), 'attribute')
})

test('别名片段仅在主检索为空时启用，不改变已有排名或排除项', async () => {
  const { withFragments } = await import('./fragments.mjs')
  const { synthetic } = await import('./synthetic.mjs')
  const { items } = synthetic(false)
  const primary = { search: async () => [] }
  const service = withFragments(primary, items)
  const query = '例会上记了什么？'
  const [hit] = await service.search(items, query)
  assert.ok(hit)
  assert.deepEqual(await service.search(items, query, { exclude: [hit.id] }), [])
  for (const patch of [{ version: 'stale' }, { kind: 'todo' }, { done: true }]) {
    assert.deepEqual(await service.search([{ ...hit, ...patch }], query), [])
  }
  const preferred = [items[4], items[2]]
  primary.search = async () => preferred
  assert.equal(await service.search(items, query), preferred)
})

test('片段不能跨别名拼接、复用版本或凭公共字符猜测，也不能把普通倒序词当作改写', async () => {
  const { fragmentModel } = await import('./fragments.mjs')
  const items = ['归档合同后放进文件柜', '上海出行去虹桥', '机票在邮箱里'].map((text, id) => ({
    text,
    id,
    version: '1',
  }))
  const model = fragmentModel(items, [['合同归档 文件整理'], ['上海旅行'], ['订机票 航班信息']])
  const search = (query) => model.search({ items, query }).map((hit) => hit.id)
  assert.deepEqual(search('合同如何归类'), [0])
  assert.deepEqual(search('合同文件'), [])
  assert.deepEqual(search('给机票订哪天'), [2])
  assert.deepEqual(search('合同，归谁负责'), [])
  assert.deepEqual(model.search({ items: [{ ...items[0], version: '2' }], query: '合同归类' }), [])
  assert.deepEqual(search('海上风浪大吗'), [])
  assert.deepEqual(search('机票在哪里订'), [2])
  assert.deepEqual(search('合同归档和上海旅行'), [])
})

test('简短能力问句与品牌要有对应对象的原文依据', async () => {
  const { evidence } = await import('./evidence.mjs')
  for (const [query, yes, no] of [
    ['相机能防水吗？', '相机能防水。', '相机只能防尘，手表防水。'],
    ['音响能串联吗？', '音响不支持串联。', '音响能调音量。'],
    ['雨衣可以机洗吗？', '雨衣可机洗。', '雨衣是蓝色的。'],
    ['电池是什么品牌？', '电池牌子是星舟。', '电池一年换一次。'],
    ['望远镜用哪个牌子？', '望远镜品牌为星舟。', '望远镜品牌是待定。'],
  ]) {
    assert.equal(evidence(query, yes), null, query)
    assert.ok(evidence(query, no), query)
  }
})
