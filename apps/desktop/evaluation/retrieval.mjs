// Offline ablation. Do not derive metadata from the expected answers.
import assert from 'node:assert/strict'
import { withFragments } from './fragments.mjs'
import { bm25Model, createMemorySearch, lexicalModel, metadataModel } from '@aria/contracts/retrieval'
import { annotated, expanded } from './annotations.mjs'
import { relatedPersonal, searchPersonal } from '@aria/contracts/personal'
import { synthetic, evaluate, compareEvidence } from './synthetic.mjs'
import { parseArgs } from 'node:util'
import { meetsRecallGate } from './metrics.mjs'

const { values } = parseArgs({ options: { transfer: { type: 'boolean' } } })
const { items, cases } = synthetic(values.transfer)
const p95 = (samples) => +samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1].toFixed(3)
const extended = expanded(items)
const bm25 = bm25Model()
const metadata = metadataModel()
const labeled = annotated(items)
const aliases = annotated(items, ['aliases'])
const entities = annotated(items, ['entities'])
// Replay the sent text verbatim as a local search. No intent inference or automatic citation.
const sent = {
  id: 'sent-local',
  access: 'manual-only',
  search: ({ items, query }) =>
    searchPersonal(items, query, { limit: items.length }).map(({ item }, i) => ({
      id: item.id,
      version: item.version,
      score: items.length - i,
    })),
}
for (const [label, models, pool = items] of [
  ['baseline', [lexicalModel]],
  ['bm25', [bm25]],
  ['unlabeled', [metadata]],
  ['unlabeled-fusion', [lexicalModel, bm25, metadata]],
  ['aliases', [aliases]],
  ['entities', [entities]],
  ['metadata', [labeled]],
  ['alias-fusion', [lexicalModel, bm25, aliases]],
  ['labeled-fusion', [lexicalModel, bm25, labeled]],
  ['expanded', [lexicalModel, bm25], extended],
  ['expanded-alias', [lexicalModel, bm25, aliases], extended],
  ['fragment-fallback', [lexicalModel, bm25, aliases], extended],
  ['sent-expanded-alias', [sent, bm25, aliases], extended],
  ['sent-expanded', [sent, bm25], extended],
  ['sent-baseline', [sent]],
  ['sent-alias-fusion', [sent, bm25, aliases]],
  ['sent-fusion', [sent, bm25, labeled]],
]) {
  const context = models.includes(sent) ? 'manual' : 'draft'
  const primary = createMemorySearch(context, models)
  const service = label === 'fragment-fallback' ? withFragments(primary, items) : primary
  const timings = []
  const rankings = []
  const candidates = []
  for (const { text } of cases) {
    const start = performance.now()
    const hits = await service.search(pool, text)
    candidates.push(hits)
    const ids = hits.map((item) => item.id)
    timings.push(performance.now() - start)
    if (models.length === 1 && models[0] === lexicalModel)
      assert.deepEqual(
        ids,
        relatedPersonal(items, text).map((hit) => hit.item.id),
      )
    if (ids.length) {
      const blocked = await service.search(pool, text, { exclude: ids })
      assert(!blocked.some(({ id }) => ids.includes(id)))
    }
    rankings.push(ids)
  }
  const stats = evaluate(cases, rankings)
  const { hits, groups, falseShows } = stats
  if (context === 'draft') {
    const filterTimes = []
    const checked = compareEvidence(items, cases, candidates, filterTimes)
    checked.filterP95ms = p95(filterTimes)
    console.log(label + '-checked', JSON.stringify(checked))
    if (label === 'baseline' || label === 'expanded-alias' || label === 'fragment-fallback') {
      assert.equal(checked.lost, 0)
      assert(checked.falseShows <= 2)
    }
  }
  console.log(label, {
    ...(values.transfer
      ? { negativeBreakdown: stats.negativeBreakdown, top1: stats.top1, extraSuggestions: stats.extraSuggestions }
      : {}),
    ...(context === 'draft' ? { passed: meetsRecallGate(stats) } : {}),
    positives: stats.positives,
    negatives: groups.none.total,
    p95ms: p95(timings),
    hits,
    literal: groups.literal.hits,
    paraphrase: groups.paraphrase.hits,
    falseShows,
  })
}
