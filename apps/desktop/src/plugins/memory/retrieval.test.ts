import { test, expect } from 'vitest'
import { recallPersonal, relatedPersonal, searchPersonal } from '@aria/contracts/personal'
import type { PersonalItem } from '@aria/contracts'

const item = (overrides: Partial<PersonalItem> & { id: string; text: string }): PersonalItem => ({
  version: 'v-' + overrides.id,
  kind: 'knowledge',
  pinned: false,
  done: false,
  created: 1,
  updated: 1,
  ...overrides,
})

const items: PersonalItem[] = [
  item({ id: 'port', text: 'Aria 的部署端口是 3211', updated: 10 }),
  item({
    id: 'weekly',
    text: '周报模板放在项目说明里',
    source: { engine: 'chat', conversation: 'c1', message: '1', title: '部署记录' },
    updated: 20,
  }),
  item({ id: 'prefer', kind: 'preference', text: '喜欢先看结论', updated: 30 }),
  item({ id: 'docs', text: '项目的说明文档', updated: 5 }),
  item({ id: 'done', kind: 'todo', text: '部署端口待确认', done: true, updated: 40 }),
]

test('检索按内容、来源和分类匹配，并优先精确命中', () => {
  expect(searchPersonal(items, '端口').map((hit) => hit.item.id)).toEqual(['port', 'done'])
  expect(searchPersonal(items, '端口', { kind: 'knowledge' }).map((hit) => hit.item.id)).toEqual(['port'])
  const deploy = searchPersonal(items, '部署').map((hit) => hit.item.id)
  expect(deploy[0]).toBe('port')
  expect(deploy).toContain('weekly')
  expect(searchPersonal(items, '部署记录').map((hit) => hit.item.id)).toEqual(['weekly'])
  expect(searchPersonal(items, '偏好').map((hit) => hit.item.id)).toEqual(['prefer'])
  expect(searchPersonal(items, '知识库', { kind: 'todo' })).toEqual([])
})

test('中文长词支持二元组部分匹配，多词优先全部命中并保留部分命中', () => {
  const ids = searchPersonal(items, '项目说明').map((hit) => hit.item.id)
  expect(ids).toEqual(['weekly', 'docs'])
  expect(searchPersonal(items, '部署 端口').map((hit) => hit.item.id)).toEqual(['port', 'done'])
  expect(searchPersonal(items, '部署 不存在').map((hit) => hit.item.id)).toContain('port')
  expect(searchPersonal(items, '端口？').map((hit) => hit.item.id)).toEqual(['port', 'done'])
})

test('空查询按最近更新排序且未完成待办优先，限制数量', () => {
  const all = searchPersonal(items, '')
  expect(all.map((hit) => hit.item.id)).toEqual(['prefer', 'weekly', 'port', 'docs', 'done'])
  expect(searchPersonal(items, '', { limit: 2 }).map((hit) => hit.item.id)).toEqual(['prefer', 'weekly'])
  expect(searchPersonal(items, '部署', { limit: 1 }).map((hit) => hit.item.id)).toEqual(['port'])
})

test('英文按词边界匹配并支持前缀', () => {
  const list = [
    item({ id: 'deploy', text: 'deployment guide for the gateway', updated: 2 }),
    item({ id: 'support', text: 'support the gateway port', updated: 1 }),
  ]
  expect(searchPersonal(list, 'deploy').map((hit) => hit.item.id)).toEqual(['deploy'])
  expect(searchPersonal(list, 'port').map((hit) => hit.item.id)).toEqual(['support'])
  expect(searchPersonal(list, 'support').map((hit) => hit.item.id)).toEqual(['support'])
})

test('草稿相关记忆建议排除待办、已选和已跳过条目', () => {
  const draft = '部署 Aria 的端口怎么改？'
  expect(relatedPersonal(items, draft).map((hit) => hit.item.id)).toEqual(['port'])
  expect(relatedPersonal(items, draft, { exclude: ['port'] })).toEqual([])
  expect(relatedPersonal(items, '短', {})).toEqual([])
  expect(relatedPersonal(items, '请问这个可以怎么用')).toEqual([])
})

test('相关记忆按命中词权重排序并限制数量', () => {
  const list = [
    item({ id: 'a', text: '部署端口是 3211', updated: 1 }),
    item({ id: 'b', text: '部署说明：先停服务再升级', updated: 2 }),
    item({ id: 'c', text: '端口转发规则', updated: 3 }),
  ]
  const hits = relatedPersonal(list, '部署服务的端口和升级步骤', { limit: 2 })
  expect(hits.map((hit) => hit.item.id)).toEqual(['b', 'a'])
  expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
  expect(relatedPersonal(list, '部署服务的端口和升级步骤', { limit: 1 }).map((hit) => hit.item.id)).toEqual(['b'])
})

test('英文建议不把词内子串当作命中', () => {
  const list = [item({ id: 'support', text: 'support the gateway', updated: 1 })]
  expect(relatedPersonal(list, 'how do I configure the port')).toEqual([])
  expect(relatedPersonal(list, 'how do I get support here').map((hit) => hit.item.id)).toEqual(['support'])
})

test('本机召回在过滤前绑定分数，允许无关问题返回空结果', () => {
  const pool = [
    item({ id: 'p', text: '生产环境每周二发布' }),
    item({ id: 't', kind: 'todo', text: '确认生产环境' }),
    item({ id: 's', text: '本周线上版本计划' }),
    item({ id: 'd', text: '已结束的讨论', done: true }),
  ]
  const query = '线上版本星期几更新'
  expect(recallPersonal(pool, query, [0.91, 1, 0.97, 1], { exclude: ['s'] }).map((h) => h.item.id)).toEqual(['p'])
  expect(recallPersonal(pool, '如何修理自行车', [0.04, 0.1, 0.03, 0])).toEqual([])
  expect(recallPersonal(pool, '短', [1, 1, 1, 1])).toEqual([])
  for (const scores of [[0], [NaN, 0, 0, 0], [0, Infinity, 0, 0], [0, 0, -1.1, 0], [0, 0, 0, 1.1]])
    expect(() => recallPersonal(pool, query, scores)).toThrow('INVALID_EMBEDDING')
})

test('召回按规范化正文去重并屏蔽跳过内容的所有副本，拒绝混合版本', () => {
  const first = item({ id: 'first', text: 'Ａria 部署端口 3211' })
  const copy = item({ id: 'copy', text: ' aria 部署端口 3211 ' })
  const query = 'Aria 部署端口怎么配置？'
  expect(recallPersonal([first, copy], query, [0.7, 0.9]).map((h) => h.item.id)).toEqual(['copy'])
  expect(recallPersonal([first, copy], query, [0.7, 0.9], { exclude: ['first'] })).toEqual([])
  expect(() => recallPersonal([first, { ...first, version: 'new' }], query, [0.9, 1])).toThrow('INVALID_EMBEDDING')
})

test('完整标签与标识符可独立命中，不接受词内子串或相近的编号', () => {
  const pool = [
    item({ id: 'a', text: 'support the gateway', tags: ['项目甲'] }),
    item({ id: 'b', text: '请查工单 AR-3211 的记录' }),
    item({ id: 'c', text: '请查工单 AR-32110 的记录' }),
  ]
  const ids = (text: string) => recallPersonal(pool, text, [0, 0, 0]).map((h) => h.item.id)
  expect(ids('how do I configure the port')).toEqual([])
  expect(ids('项目甲如何迭代')).toEqual(['a'])
  expect(ids('项目如何迭代')).toEqual([])
  expect(ids('ar-3211')).toEqual(['b'])
  expect(ids('请查工单 AR-3212 的记录')).toEqual([])
})

test('正文尾部仍可命中。最多三条，同分依次按更新时间和 ID 排序', () => {
  const pool = ['d', 'a', 'b', 'c'].map((id, i) =>
    item({ id, text: id + '全文'.repeat(1600) + '部署端口', updated: i === 3 ? 2 : 1 }),
  )
  expect(recallPersonal(pool, '部署端口在哪里', [0, 0, 0, 0]).map((h) => h.item.id)).toEqual(['c', 'a', 'b'])
  expect(recallPersonal(pool, '如何修理自行车', [0, 0, 0, 0])).toEqual([])
})

test('中文改写允许三个有序的正文用字，中间插词不丢失信号', () => {
  const pool = [
    item({ id: 'match', text: '开学前请带学生证' }),
    item({ id: 'reverse', text: '证件办好给学生，今天开会' }),
    item({ id: 'far', text: '开会' + '其他细节'.repeat(20) + '学生证' }),
  ]
  expect(recallPersonal(pool, '开课要拿学籍证吗？', [0.1, 0.2, 0.3]).map((h) => h.item.id)).toEqual(['match'])
})

test('连续四字词不因分词和助词拆分而丢失', () => {
  const pool = [item({ id: 'session', text: '周会纪要存在资料库' })]
  expect(recallPersonal(pool, '周会纪要放哪了？', [0.1]).map((h) => h.item.id)).toEqual(['session'])
})
