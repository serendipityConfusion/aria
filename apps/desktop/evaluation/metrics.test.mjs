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
