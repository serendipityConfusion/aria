import { test, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import {
  hybridPersonal,
  weeklyReview,
  personalBytes,
  personalFits,
  personalSize,
  previewImports,
  searchPersonal,
  splitPersonalFile,
} from '@aria/contracts/personal'
import { PersonalLibrary } from './personal.js'

test('仅解析文本文件，预览按段落拆分且不截断 Unicode', () => {
  const entries = splitPersonalFile('资料.md', '介绍\r\n# 结论\r\n内容\n\n' + '甲'.repeat(5999) + '🌱')
  expect(entries.map((i) => i.text)).toEqual(['介绍', '# 结论\n内容', '甲'.repeat(5999), '🌱'])
  expect(() => splitPersonalFile('notes.pdf', 'hi')).toThrow()
  expect(() => splitPersonalFile('notes.txt', 'a\0b')).toThrow()
  expect(() => splitPersonalFile('notes.txt', 'a\n\n'.repeat(101))).toThrow('PERSONAL_BATCH')
})

test('批量导入 50 条，保存、标签、合并、批删与过期版本均原子校验并保留来源', async () => {
  const db = new Database(await createPgliteDriver('memory://'))
  const library = new PersonalLibrary(db, randomBytes(32))
  const change = (body: unknown) => library.change('main', body)
  try {
    await library.init()
    const entries = splitPersonalFile(
      '文件夹/项目.txt',
      Array.from({ length: 50 }, (_, i) => '会议准备 ' + i).join('\n\n'),
    )
    const list = await change({ action: 'import', entries })
    expect(list).toHaveLength(50)
    expect(previewImports([], entries)).toEqual({ count: 50, bytes: personalSize(list) })
    expect(previewImports(list, entries).bytes).toBe(personalSize([...list, ...list]))
    expect(list.every((i) => !i.pinned && !i.automatic)).toBe(true)
    expect(await library.list('life')).toEqual([])
    expect(JSON.stringify((await db.sql().query('SELECT * FROM desktop_personal')).rows)).not.toContain('会议准备')
    await expect(change({ action: 'import', entries: [...entries, { title: 'ok', text: '' }] })).rejects.toThrow(
      'INVALID_MESSAGE',
    )
    const refs = list.slice(0, 2)
    expect(await library.embeddingInput('main', { items: refs, external: false })).toEqual(['会议准备 0', '会议准备 1'])
    await expect(library.embeddingInput('main', { items: refs, external: true })).rejects.toThrow('FORBIDDEN')
    await expect(library.embeddingInput('life', { items: refs, external: false })).rejects.toThrow('PERSONAL_CHANGED')
    const [original] = list
    const [changed] = await change({
      action: 'save',
      id: original!.id,
      version: original!.version,
      entry: { kind: 'knowledge', text: '仅修改这一条', pinned: false },
    })
    expect(changed?.origins?.[0]?.text).toBe('会议准备 0')
    await expect(library.embeddingInput('main', { items: refs, external: false })).rejects.toThrow('PERSONAL_CHANGED')
    refs[0] = changed!
    const entry = { kind: 'memory', text: '新会议', pinned: false, tags: ['公司', '公司', '项目组'] }
    await expect(change({ action: 'merge', refs, entry: { ...entry, tags: ['x'.repeat(33)] } })).rejects.toThrow(
      'INVALID_MESSAGE',
    )
    expect(await library.list('main')).toHaveLength(50)
    const merged = await change({ action: 'merge', refs, entry })
    expect(merged).toHaveLength(49)
    expect(merged[0]?.origins?.map((i) => i.text)).toEqual(['会议准备 0', '会议准备 1'])
    expect(merged[0]?.tags).toEqual(['公司', '项目组'])
    expect(searchPersonal(merged, '公司')[0]?.item.id).toBe(merged[0]!.id)
    await expect(change({ action: 'deleteMany', refs: [merged[1], list[0]] })).rejects.toThrow('PERSONAL_CHANGED')
    expect(await library.list('main')).toHaveLength(49)
    expect(personalFits(Array(2001).fill(merged[0]))).toBe(false)
    expect(personalFits(Array(1000).fill({ ...merged[0], text: '长'.repeat(6000) }))).toBe(false)
    expect(await change({ action: 'deleteMany', refs: merged })).toEqual([])
    const saved = await change({ action: 'save', entry: { ...entry, text: '🌱'.repeat(520) } })
    expect(await library.embeddingInput('main', { items: saved, external: true })).toEqual(['🌱'.repeat(512)])
    await change({ action: 'save', id: saved[0]!.id, version: saved[0]!.version, entry })
    await expect(library.embeddingInput('main', { items: saved, external: true })).rejects.toThrow('PERSONAL_CHANGED')
  } finally {
    await db.close()
  }
}, 30000)

const base = {
  kind: 'todo',
  id: '1',
  version: 'a',
  created: 1,
  updated: 1,
  text: '处理订单',
  pinned: false,
  done: false,
} as const

test('周回顾按完成时间汇总，旧记录兼容更新时间，已重新打开的待办只出现一次', () => {
  const day = 86400000,
    now = 20 * day
  const completed = { ...base, done: true, updated: now }
  expect(
    weeklyReview(
      [
        base,
        { ...completed, text: '上一周', completedAt: now - 7 * day - 1 },
        { ...completed, text: '刚好七天', completedAt: now - 7 * day },
        { ...completed, text: '旧数据' },
        { ...completed, text: '未来记录', completedAt: now + 1 },
        { ...base, kind: 'knowledge', text: '其他分类' },
      ],
      now,
    ),
  ).toBe('近 7 天完成（2）\n· 刚好七天\n· 旧数据\n\n待跟进（1）\n· 处理订单')
})

test('混合检索保留关键词权重，拒绝无效相似度和数量不符的结果', () => {
  const items = [
    { ...base, kind: 'memory' as const },
    { ...base, id: '2', text: '另一个条目' },
  ]
  expect(hybridPersonal(items, '处理订单', [0.5, 0.6])[0]?.item).toBe(items[0])
  expect(hybridPersonal(items, '无关词', [0.2, 0.9], { limit: 1 }).map((r) => r.item)).toEqual([items[1]])
  for (const scores of [[0], [0, NaN], [0, Infinity], [0, 2]])
    expect(() => hybridPersonal(items, '问题', scores)).toThrow('INVALID_EMBEDDING')
})

test('条数和 UTF-8 JSON 字节配额均包含边界，来源也计入配额', () => {
  const items = Array.from({ length: 2000 }, () => ({ ...base, text: '测试' }))
  expect(personalFits(items)).toBe(true)
  const gap = personalBytes - personalSize(items)
  const text = 'a'.repeat(Math.floor(gap / items.length))
  for (const item of items) item.text += text
  items[0]!.text += 'a'.repeat(gap % items.length)
  expect(personalSize(items)).toBe(personalBytes)
  expect(personalFits(items)).toBe(true)
  items[0]!.text += 'x'
  expect(personalFits(items)).toBe(false)
})
