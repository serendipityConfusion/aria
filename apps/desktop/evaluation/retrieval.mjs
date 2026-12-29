// Offline ablation. Do not derive metadata from the expected answers.
import assert from 'node:assert/strict'
import { bm25Model, createMemorySearch, lexicalModel, metadataModel } from '@aria/contracts/retrieval'
import { annotated, expanded } from './annotations.mjs'
import { relatedPersonal, searchPersonal } from '@aria/contracts/personal'
import { queries, items } from './recall.mjs'
import { negatives } from './negatives.mjs'
import { meetsRecallGate, measure } from './metrics.mjs'

const cases = [
  ...queries.map(({ text, id, paraphrase }) => ({
    text,
    expected: [id],
    group: paraphrase ? 'paraphrase' : 'literal',
  })),
  ...negatives,
]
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
  ['sent-expanded-alias', [sent, bm25, aliases], extended],
  ['sent-expanded', [sent, bm25], extended],
  ['sent-baseline', [sent]],
  ['sent-alias-fusion', [sent, bm25, aliases]],
  ['sent-fusion', [sent, bm25, labeled]],
]) {
  const context = models.includes(sent) ? 'manual' : 'draft'
  const service = createMemorySearch(context, models)
  const timings = []
  const rankings = []
  for (const { text } of cases) {
    const start = performance.now()
    const ids = (await service.search(pool, text)).map((item) => item.id)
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
  const stats = measure(cases, (_, i) => rankings[i])
  const { hits, groups, falseShows } = stats
  console.log(label, {
    ...(context === 'draft' ? { passed: meetsRecallGate(stats) } : {}),
    positives: stats.positives,
    negatives: groups.none.total,
    p95ms: +timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1].toFixed(3),
    hits,
    literal: groups.literal.hits,
    paraphrase: groups.paraphrase.hits,
    falseShows,
  })
}
