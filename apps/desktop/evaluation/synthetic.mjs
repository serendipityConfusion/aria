import { filterSuggestions } from './evidence.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { items, queries } from './recall.mjs'
import { negatives } from './negatives.mjs'
import { items as fresh } from './transfer-items.mjs'
import { cases } from './transfer-cases.mjs'
import { labels } from './annotations.mjs'
import { validateHoldout, measure, meetsRecallGate } from './metrics.mjs'

const dev = {
  items,
  cases: [
    ...queries.map(({ text, id, paraphrase }) => ({
      text,
      expected: [id],
      group: paraphrase ? 'paraphrase' : 'literal',
    })),
    ...negatives,
  ],
}
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function synthetic(transfer) {
  if (!transfer) return dev
  labels(fresh) // verify the document and annotation snapshot before any scoring
  assert.equal(hash(cases), 'e501723653d9c34d53c896e6c7b88a270f6112989c07646422cd8553abdfe274')
  const data = { items: fresh, cases }
  validateHoldout(data, dev)
  for (const group of ['literal', 'paraphrase']) {
    assert.deepEqual(
      cases
        .filter((c) => c.group === group)
        .flatMap((c) => c.expected)
        .sort(),
      fresh.map((i) => i.id).sort(),
    )
  }
  for (const near of [true, false]) assert.equal(cases.filter((c) => c.group === 'none' && c.near === near).length, 10)
  return data
}
export function evaluate(cases, rankings) {
  const stats = measure(cases, (_, i) => rankings[i])
  if (cases.some((c) => c.near === true)) {
    const positives = cases.flatMap(({ expected }, i) =>
      expected.length ? [{ expected, top: rankings[i].slice(0, 3) }] : [],
    )
    stats.top1 = positives.filter(({ expected, top }) => expected.includes(top[0])).length
    stats.extraSuggestions = positives.filter(({ expected, top }) => top.some((id) => !expected.includes(id))).length
    const count = (near) => cases.filter((c, i) => c.near === near && rankings[i].length).length
    stats.negativeBreakdown = { near: count(true), unrelated: count(false) }
    assert.equal(stats.falseShows, stats.negativeBreakdown.near + stats.negativeBreakdown.unrelated)
  }
  return stats
}

export function compareEvidence(items, cases, rankings, timings) {
  const filtered = rankings.map((hits, i) => {
    const start = performance.now()
    const result = filterSuggestions(items, cases[i].text, hits)
    timings?.push(performance.now() - start)
    return result
  })
  const ids = (rows) => rows.map((hits) => hits.map((h) => h.id))
  const before = ids(rankings)
  const after = ids(filtered)
  const stats = evaluate(cases, after)
  const hit = (row, i) => row[i].slice(0, 3).some((id) => cases[i].expected.includes(id))
  return {
    ...stats,
    passed: meetsRecallGate(stats),
    lost: cases.filter((_, i) => hit(before, i) && !hit(after, i)).length,
    gained: cases.filter((_, i) => !hit(before, i) && hit(after, i)).length,
    suppressed: cases.filter((c, i) => !c.expected.length && before[i].length && !after[i].length).length,
  }
}
