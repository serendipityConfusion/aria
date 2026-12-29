// New synthetic subjects. Score the extra route in isolation so a lexical
// hit cannot mask an unsupported suggestion. No production search or data.
import assert from 'node:assert/strict'
import { createMemorySearch, lexicalModel, bm25Model, metadataModel } from '@aria/contracts/retrieval'
import { filterSuggestions } from './evidence.mjs'
import { fragmentModel } from './fragments.mjs'

const development = [
  ['乐谱收在琴房抽屉。', '乐谱存放', '乐谱放哪里？', '乐谱的纸张规格有哪些？'],
  ['轮胎在北门修理铺更换。', '换轮胎', '轮胎换新去哪家店？', '轮胎换一次多少钱？'],
  ['借伞找前台。', '借伞服务', '伞借来找谁？', '伞借用能留几天？'],
  ['包裹寄到园区东门。', '寄包裹', '包裹要寄去哪里？', '包裹寄件能保价吗？'],
  ['会议室钥匙由物业保管。', '钥匙保管', '钥匙谁来保管？', '钥匙保管要交多少钱？'],
  ['厨房滤芯每半年更换。', '换滤芯', '滤芯换一次隔多久？', '滤芯换什么牌子？'],
  ['接孩子要带接送卡。', '接送凭证', '接送要什么证件？', '接送的车型有哪些？'],
  ['剧场入场需要出示电子票。', '剧场门票', '剧场用哪种票？', '剧场票去哪儿退？'],
]
// Separate post-design diagnostic. Report failures without modifying the examples.
const fresh = [
  ['毛毯放在客房衣柜。', '毛毯收纳', '毛毯收哪儿了？', '毛毯收起来前要洗吗？'],
  ['冰箱维修联系售后。', '修冰箱', '冰箱修理找谁？', '冰箱修理怎么收费？'],
  ['报刊每月十五号续订。', '订报刊', '报刊订阅几号续？', '报刊订阅可以退款吗？'],
  ['班车从西门发车。', '班车发车', '班车从哪儿发？', '班车发车时刻是几点？'],
  ['小狗疫苗记录在宠物医院。', '狗疫苗档案', '狗打针的档案在哪里？', '狗疫苗打哪个牌子？'],
  ['租船到湖边服务亭登记。', '租船手续', '船租用去哪登记？', '船租用能带小孩吗？'],
  ['毕业证书锁在书房保险柜。', '证书存放', '证书放哪儿？', '证书丢了怎么补办？'],
  ['花瓶碎片用厚纸包好再丢。', '碎片处理', '花瓶碎了如何处理？', '碎片处理要戴手套吗？'],
]
async function check(rows) {
  const items = rows.map(([text], i) => ({ id: String(i), version: '1', kind: 'knowledge', done: false, text }))
  const service = createMemorySearch('draft', [
    fragmentModel(
      items,
      rows.map(([, alias]) => [alias]),
    ),
  ])
  const pool = items.map((item, i) => ({ ...item, text: item.text + ' ' + rows[i][1] }))
  const primary = createMemorySearch('draft', [
    lexicalModel,
    bm25Model(),
    metadataModel(({ id, version }) => ({ version, aliases: [rows[Number(id)][1]], entities: [] })),
  ])
  const stats = { pairs: rows.length, hits: 0, wrong: 0, falseShows: 0, addedHits: 0, addedFalseShows: 0 }
  for (const [i, [, , yes, no]] of rows.entries()) {
    for (const query of [yes, no]) {
      const hits = filterSuggestions(items, query, await service.search(items, query))
      assert(hits.length <= 1)
      if (!hits.length) continue
      const empty = !(await primary.search(pool, query)).length
      if (query === no) {
        stats.falseShows++
        if (empty) stats.addedFalseShows++
      } else if (hits[0].id === String(i)) {
        stats.hits++
        if (empty) stats.addedHits++
      } else stats.wrong++
    }
  }
  return stats
}
const stats = await check(development)
console.log('development', stats)
const diagnostic = await check(fresh)
console.log('fresh', diagnostic)
assert(diagnostic.hits >= 6)
assert.equal(diagnostic.wrong, 0)
assert(diagnostic.falseShows <= 2)
assert.equal(diagnostic.addedFalseShows, 0)
assert.equal(stats.hits, development.length)
assert.equal(stats.wrong, 0)
assert.equal(stats.falseShows, 0)
