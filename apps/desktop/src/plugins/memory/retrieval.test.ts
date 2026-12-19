import { test, expect } from 'vitest'
import { relatedPersonal, searchPersonal } from '@aria/contracts/personal'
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
