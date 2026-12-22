import { expect, test } from 'vitest'
import type { PersonalItem } from '@aria/contracts'
import {
  bm25Model,
  createMemorySearch,
  draftSearch,
  hybridModel,
  lexicalModel,
  metadataModel,
  type RetrievalModel,
} from '@aria/contracts/retrieval'
import { hybridPersonal, relatedPersonal } from '@aria/contracts/personal'

function item(id: string, text = '部署端口说明'): PersonalItem {
  return { id, text, version: '1', updated: 1, created: 1, kind: 'knowledge', done: false, pinned: false }
}
const query = '部署端口在哪里'
const pool = ['a', 'b', 'c', 'd'].map((id) => item(id))

test('custom model gets only eligible items and cannot inject stale, duplicate or unknown hits', async () => {
  const model: RetrievalModel = {
    id: 'independent',
    access: 'local',
    async search({ items }) {
      expect(items).toEqual(pool)
      return [
        { id: 'd', version: 'old', score: 900 },
        { id: 'd', version: '1', score: Infinity },
        { id: 'unknown', version: '1', score: 80 },
        ...['a', 'a', 'b', 'c'].map((id, score) => ({ id, version: '1', score })),
      ]
    },
  }
  const service = createMemorySearch('draft', [model])
  const items = [...pool, item('skip'), { ...item('done'), done: true }, { ...item('todo'), kind: 'todo' as const }]
  expect(await service.search(items, query, { exclude: ['skip'] })).toEqual([pool[2], pool[1], pool[0]])
  expect(await service.search(items, '短')).toEqual([])
  expect(() => createMemorySearch('draft', [model, model])).toThrow()
})

test('manual similarity receives only versioned refs and preserves hybrid ordering', async () => {
  const scores = [0.1, 0.4, 0.9, 0.2]
  const model = hybridModel('system', async (text, refs) => {
    expect(text).toBe(query)
    expect(refs).toEqual(pool.map(({ id, version }) => ({ id, version })))
    return scores
  })
  expect(() => createMemorySearch('draft', [model])).toThrow()
  expect(() => createMemorySearch('manual', [model, hybridModel('other', async () => [])])).toThrow()
  const manual = createMemorySearch('manual', [model])
  expect(await manual.search(pool, query)).toEqual(hybridPersonal(pool, query, scores).map((h) => h.item))
  await expect(createMemorySearch('manual', [hybridModel('bad', async () => [])]).search(pool, query)).rejects.toThrow(
    'INVALID_EMBEDDING',
  )
})

test('default suggestions retain lexical order and limit, cancelled requests never return', async () => {
  expect(await draftSearch.search(pool, query)).toEqual(relatedPersonal(pool, query).map((h) => h.item))
  const controller = new AbortController()
  const result = draftSearch.search(pool, query, { signal: controller.signal })
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})

test('BM25 rewards term frequency and abstains on a single overlap', async () => {
  const model = createMemorySearch('draft', [bm25Model()])
  const docs = [item('a', 'review queue cache secret'), item('b', 'review queue review queue')]
  expect(await model.search(docs, 'review queue')).toEqual([docs[1], docs[0]])
  expect(await model.search(docs, 'review only')).toEqual([])
  expect(await model.search([{ ...docs[0]!, version: '2', text: 'updated' }], 'review queue')).toEqual([])
})

test('metadata uses explicit versioned aliases, tags and exact entity tokens', async () => {
  const model = metadataModel(({ id, version }) =>
    id === 'b' && version === '1' ? { aliases: ['工作总结'], entities: ['3211'] } : undefined,
  )
  const service = createMemorySearch('draft', [model])
  expect(await service.search(pool, '工作总结何时提交')).toEqual([pool[1]])
  expect(await service.search(pool, '端口 32110')).toEqual([])
  expect(await service.search(pool, '端口 3211')).toEqual([pool[1]])
  expect(await service.search([{ ...pool[1]!, version: '2' }], '工作总结何时提交')).toEqual([])
  const tagged = { ...pool[3]!, tags: ['部署端口'] }
  expect(await createMemorySearch('draft', [lexicalModel, model]).search([...pool.slice(0, 3), tagged], query)).toEqual(
    [tagged, pool[0], pool[1]],
  )
})

test('optional local model failure preserves lexical suggestions without retrying', async () => {
  const broken: RetrievalModel = {
    id: 'offline',
    access: 'local',
    search() {
      throw Error('UNAVAILABLE')
    },
  }
  expect(await createMemorySearch('draft', [broken, lexicalModel]).search(pool, query)).toEqual(
    await draftSearch.search(pool, query),
  )
  await expect(createMemorySearch('manual', [broken]).search(pool, query)).rejects.toThrow('UNAVAILABLE')
})
