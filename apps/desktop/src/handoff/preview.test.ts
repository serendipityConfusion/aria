import { expect, test } from 'vitest'
import { assemble, budget, safeText } from './preview.js'
import type { CodexEntry } from '@aria/contracts'

const entry = (id: string, kind: CodexEntry['kind'], text: string, turnId = 't'): CodexEntry => ({
  id,
  kind,
  title: '',
  text,
  turnId,
  status: 'completed',
})
test('只带可核实的主线程片段，工具回显、私密原文、附件、旧回答不出库', () => {
  expect(
    safeText([
      entry('1', 'user', '整理周报'),
      entry('2', 'command', 'secret result'),
      entry('3', 'answer', 'secret result'),
    ]),
  ).toEqual(['整理周报'])
  expect(
    safeText([
      entry('1', 'user', '目标'),
      entry('summary', 'reasoning', '本机思考摘要'),
      entry('2', 'answer', '条目甲'),
      entry('3', 'user', '仅中文', 'b'),
      entry('4', 'answer', '条目乙', 'b'),
    ]),
  ).toEqual(['目标', '条目甲', '仅中文', '条目乙'])
  expect(
    safeText([
      entry('1', 'user', '目标'),
      { ...entry('2', 'answer', '子任务'), agent: 'child' },
      entry('3', 'user', 'api_key = secret'),
      entry('4', 'user', '查看 /Users/test/file'),
      entry('5', 'user', 'git diff --stat'),
      { ...entry('6', 'user', '资料'), title: '1 张图片' },
      { id: '7', kind: 'answer', title: '', text: '旧回答' },
    ]),
  ).toEqual(['目标', '资料'])
  expect(
    safeText([
      { ...entry('1', 'user', '继续'), personalRefs: [{ id: 'm', version: 'v' }] },
      entry('2', 'answer', '复述记忆'),
    ]),
  ).toEqual(['继续'])
})
test('保留目标和最新约束，按码点裁剪、删除和重新计算', () => {
  expect(budget(8192, 2048)).toBe(1536)
  expect(budget()).toBe(1024)
  const items = [entry('1', 'user', '目标😀'.repeat(200)), entry('2', 'user', '只写中文', 'b')]
  const a = assemble(items, 128)
  expect(a.truncated).toBe(true)
  expect(a.text).toContain('目标😀')
  expect(a.text).toContain('只写中文')
  expect(a.contextChars).toBe(Array.from(a.text).length)
  expect(a.text.isWellFormed()).toBe(true)
  expect(assemble(items, 128, ['goal']).text).not.toContain('目标')
  expect(() => assemble(items, 128, ['bad'])).toThrow('INVALID_MESSAGE')
  expect(() => assemble([], 128)).toThrow('HANDOFF_EMPTY')
})

test('旧工具缺少轮次标识、跨轮回显、紧邻中文的路径和凭据均排除', () => {
  expect(
    safeText([
      entry('u', 'user', '整理资料'),
      { id: 'tool', kind: 'tool', title: '', text: '私有结果' },
      entry('a', 'answer', '私有结果'),
      entry('u2', 'user', '继续', 'v'),
      entry('a2', 'answer', '此前私有结果如下', 'v'),
      entry('u3', 'user', '查看/Users/alice/key', 'w'),
      entry('u4', 'user', '我的access_token=demo', 'x'),
    ]),
  ).toEqual(['整理资料', '继续'])
})

test('已标记轮次的工具和记忆也会影响后续回答，截断时不能推断早期来源', () => {
  const items = [
    entry('1', 'user', '做周报'),
    entry('2', 'answer', '可用模板'),
    entry('3', 'user', '读取资料', 'b'),
    entry('4', 'tool', '内部编号', 'b'),
    entry('5', 'user', '再整理', 'c'),
    entry('6', 'answer', '以下是内部编号', 'c'),
  ]
  expect(safeText(items)).toEqual(['做周报', '可用模板', '读取资料', '再整理'])
  expect(assemble(items.slice(4), 1024, [], true).text).toBe('最初请求\n再整理')
  expect(safeText([{ ...items[0]!, personalRefs: [{ id: 'ref', version: 'v' }] }, ...items.slice(4)])).toEqual([
    '做周报',
    '再整理',
  ])
})
