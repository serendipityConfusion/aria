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
// Multi-object development diagnostic. Keep distinct from the original 20 pairs.
const mixed = [
  ['东区寄存柜每天8元，西区寄存柜需刷卡。', '东区寄存柜每天多少钱？', '西区寄存柜每天多少钱？'],
  ['城际快线六点出发，到站后换乘公交。', '城际快线几点出发？', '城际快线几点到站？'],
  ['器乐课每节四十分钟，美术课自备画纸。', '器乐课每节多久？', '美术课每节多久？'],
  ['双人房含早餐，单人房每晚260元。', '单人房多少钱？', '双人房多少钱？'],
  ['急救包内有两只口罩和备用手套。', '急救包里有几只口罩？', '急救包里有几只手套？'],
  ['北塔限高四米，南塔从侧门进入。', '北塔限高多少米？', '南塔限高多少米？'],
  ['白班安排三名护士，夜班轮值。', '白班有几名护士？', '夜班有几名护士？'],
  ['纸箱限重八公斤。背包只允许随身携带。', '纸箱限重多少公斤？', '背包限重多少公斤？'],
  ['主会场座椅是红色，分会场座椅按排编号。', '主会场座椅是什么颜色？', '分会场座椅是什么颜色？'],
  ['铜版纸每张两元，牛皮纸可以裁切。', '铜版纸多少钱一张？', '牛皮纸多少钱一张？'],
  ['初级班从六岁开始招生，提高班要面试。', '初级班几岁可以报名？', '提高班几岁可以报名？'],
  ['大厅有四台打印机，扫描仪在服务台。', '大厅有几台打印机？', '大厅有几台扫描仪？'],
]
// Written after the count rules. Report separately and do not tune against these rows.
const inventory = [
  ['野餐篮里有四只纸杯和备用勺子。', '野餐篮里有几只纸杯？', '野餐篮里有几只勺子？'],
  ['前台存着纪念册以及两本签名簿。', '前台有几本签名簿？', '前台有几本纪念册？'],
  ['花房有六盆兰花和月季。', '花房有几盆兰花？', '花房有几盆月季？'],
  ['书店寄存了三件外套、围巾和帽子。', '书店寄存了几件外套？', '书店寄存了几件帽子？'],
  ['活动物料有胸卡与贴纸各八张，海报待印。', '活动物料有几张胸卡？', '活动物料有几张海报？'],
  ['相机包里有一台相机及备用闪光灯。', '相机包有几台相机？', '相机包有几台闪光灯？'],
]
const shifts = [
  ['中班配四名厨师，早班按需排班。', '中班配几名厨师？', '早班配几名厨师？'],
  ['夜班有两位保洁员，白班有三位接待员。', '夜班有几位保洁员？', '白班有几位保洁员？'],
  ['检票员早班三人，晚班未定。', '早班有几名检票员？', '晚班有几名检票员？'],
  ['A班有五名操作员和两名组长。', 'A班有几名组长？', 'B班有几名组长？'],
  ['巡逻队日班有两名队员，夜班有一名队长。', '巡逻队日班有几名队员？', '巡逻队夜班有几名队员？'],
  ['早班与中班各有三名店员，晚班未排。', '早班有几名店员？', '晚班有几名店员？'],
]
// New themes after classifier design. Keep unfamiliar units in the report.
const measures = [
  ['救援站有三艘快艇和备用帆船。', '救援站有几艘快艇？', '救援站有几艘帆船？'],
  ['茶铺备了六罐乌龙，绿茶散装。', '茶铺备了多少罐乌龙？', '茶铺备了多少罐绿茶？'],
  ['剧院备了两顶礼帽和草帽。', '剧院备了几顶礼帽？', '剧院备了几顶草帽？'],
  ['花店库存有八枝百合，玫瑰需预订。', '花店有几枝百合？', '花店有几枝玫瑰？'],
  ['剧组租了三架无人机，摄像机自带。', '剧组租了几架无人机？', '剧组租了几架摄像机？'],
  ['展厅收藏了九幅油画与素描。', '展厅收藏了几幅油画？', '展厅收藏了几幅素描？'],
  ['救助站领到五袋猫粮和狗粮。', '救助站领到几袋猫粮？', '救助站领到几袋狗粮？'],
  ['工具柜里有四柄长剑与短剑。', '工具柜里有几柄长剑？', '工具柜里有几柄短剑？'],
  ['纺织室有三绞棉线，毛线待领。', '纺织室有几绞棉线？', '纺织室有几绞毛线？'],
  ['茶楼备有两壶热茶，咖啡按杯卖。', '茶楼备有几壶热茶？', '茶楼备有几壶咖啡？'],
  ['旅店订了两间套房，标间现场登记。', '旅店订了几间套房？', '旅店订了几间标间？'],
  ['画室有五支铅笔，炭笔按盒售卖。', '画室有几支铅笔？', '画室有几盒炭笔？'],
]
// Post-change checks on different subjects. Keep separate from the original diagnostics.
const attributes = [
  ['录音笔支持声控录音。', '录音笔是否支持声控录音？', '录音笔是否支持转写？'],
  ['投影机不支持无线投屏。', '投影机是否支持无线投屏？', '投影机是否支持有线投屏？'],
  ['电子表支持计步功能。', '电子表是否支持计步？', '电子表是否支持定位？'],
  ['门铃支持夜视，门锁只支持指纹。', '门铃是否支持夜视？', '门锁是否支持夜视？'],
  ['展柜高一米。', '展柜的高度是多少？', '展柜的厚度是多少？'],
  ['地毯宽度为180厘米。', '地毯有多宽？', '地毯有多长？'],
  ['玻璃厚8毫米，玻璃宽度需现场测量。', '玻璃厚度是多少？', '玻璃宽度是多少？'],
  ['帆布长3米。', '帆布的长度是多少？', '帆布的宽度是多少？'],
  ['维修部电话 010-00000001，客服部请发邮件。', '维修部的联系电话是多少？', '客服部的联系电话是多少？'],
  ['票务中心热线 400-000-0000，退票窗口暂未开通热线。', '票务中心热线是多少？', '退票窗口热线是多少？'],
  ['接待处在二楼，电话尚未公布。', '接待处在几楼？', '接待处的电话是多少？'],
  ['服务中心单次收费十元，编号12345678。', '服务中心单次收费多少钱？', '服务中心的联系电话是多少？'],
]
const service = createMemorySearch('draft', [lexicalModel])
for (const [dataset, samples, size, lexicalBaseline = size] of [
  ['original', rows, 20, 19],
  ['mixed', mixed, 12],
  ['inventory', inventory, 6],
  ['shifts', shifts, 6],
  ['measures', measures, 12],
  ['attributes', attributes, 12, 9],
]) {
  assert.equal(samples.length, size)
  assert.equal(new Set(samples.map(([text]) => text)).size, samples.length)
  assert.equal(new Set(samples.flatMap(([, yes, no]) => [yes, no])).size, samples.length * 2)
  for (const mode of ['given-candidate', 'lexical']) {
    const result = { dataset, mode, pairs: samples.length, hit: 0, kept: 0, falseShows: 0, remaining: 0 }
    for (const [text, yes, no] of samples) {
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
    const lost = result.hit - result.kept
    const suppressed = result.falseShows - result.remaining
    console.log({ ...result, lost, suppressed })
    // Detect changes in retrieval separately from the filter's effect.
    const baseline = mode === 'lexical' ? lexicalBaseline : size
    assert.equal(result.hit, baseline)
    assert.equal(result.falseShows, baseline)
    assert.equal(lost, 0)
    assert.equal(result.remaining, 0)
  }
}
