// Post-design synthetic contrast set. Each row gives one known fact plus a
// supported and an unsupported question. Stop after reporting; do not tune here.
import { filterSuggestions } from './evidence.mjs'
import { createMemorySearch, lexicalModel } from '@aria/contracts/retrieval'
import assert from 'node:assert/strict'
const rows = [
  ['美术馆成人门票每人65元。', '美术馆成人门票多少钱？', '美术馆成人门票在哪里取？'],
  ['舞蹈教室每小时租金是120元。', '舞蹈教室每小时租金多少元？', '舞蹈教室一天租金多少钱？'],
  ['夜航渡轮从西岸码头出发。', '夜航渡轮从哪里出发？', '夜航渡轮航程要多久？'],
  ['攀岩馆的储物柜在二楼更衣区。', '攀岩馆的储物柜在几楼？', '攀岩馆的储物柜是什么颜色？'],
  ['温室参观每组最多八人。', '温室参观每组最多几人？', '温室参观今天还有多少名额？'],
  ['无线鼠标支持蓝牙连接。', '无线鼠标是否支持蓝牙？', '无线鼠标是否支持快充？'],
  ['档案馆借阅证办理需要三个工作日。', '档案馆借阅证办理需要几天？', '档案馆借阅证办理需要多少钱？'],
  ['书房书架高两米，宽一米。', '书房书架多高？', '书房书架重多少公斤？'],
  ['校车每周一早上七点发车。', '校车几点发车？', '校车每周一的车牌号是什么？'],
  ['民宿退房前把钥匙交到前台。', '民宿退房前钥匙交到哪里？', '民宿退房最晚几点？'],
  ['儿童剧演出时长约九十分钟。', '儿童剧演出要多久？', '儿童剧演出适合几岁的小朋友？'],
  ['雨衣是藏青色的。', '雨衣是什么颜色？', '雨衣是什么材质？'],
  ['观鸟活动集合地点在南门。', '观鸟活动集合地点在哪里？', '观鸟活动集合时间是几点？'],
  ['健身房月卡只限本人使用。', '健身房月卡能否转借？', '健身房月卡需要多少钱？'],
  ['瑜伽垫厚度是六毫米。', '瑜伽垫的厚度是多少？', '瑜伽垫的长度是多少？'],
  ['线下讲座需在官网预约。', '线下讲座在哪里预约？', '线下讲座还剩几张票？'],
  ['旧家具搬运按件收费。', '旧家具搬运怎么收费？', '旧家具搬运一件多少钱？'],
  ['天文台开放日安排在每个月最后一个周六。', '天文台开放日安排在什么时候？', '天文台开放日的联系电话是多少？'],
  ['采摘园提供免费停车。', '采摘园停车多少钱？', '采摘园的草莓多少钱一斤？'],
  ['自助洗衣房一次可洗五公斤。', '自助洗衣房一次能洗多重？', '自助洗衣房每次洗多久？'],
]
const service = createMemorySearch('draft', [lexicalModel])
for (const mode of ['given-candidate', 'lexical']) {
  const result = { mode, pairs: rows.length, hit: 0, kept: 0, falseShows: 0, remaining: 0 }
  for (const [text, yes, no] of rows) {
    const items = [
      { id: 'note', version: '1', kind: 'knowledge', text, done: false, pinned: false, updated: 1, created: 1 },
    ]
    for (const query of [yes, no]) {
      const ranked = mode === 'lexical' ? await service.search(items, query) : items
      const filtered = filterSuggestions(items, query, ranked)
      assert(filtered.length <= ranked.length)
      result[query === yes ? 'hit' : 'falseShows'] += ranked.length
      result[query === yes ? 'kept' : 'remaining'] += filtered.length
    }
  }
  console.log(result)
  // Regression bounds, not release criteria. Reject both pass-through and blanket suppression.
  assert(result.kept >= (mode === 'lexical' ? 17 : 18))
  assert(result.remaining <= (mode === 'lexical' ? 8 : 9))
}
