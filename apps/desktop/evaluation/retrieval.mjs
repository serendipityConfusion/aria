// Offline ablation. Do not derive metadata from the expected answers.
import assert from 'node:assert/strict'
import { bm25Model, createMemorySearch, lexicalModel, metadataModel } from '@aria/contracts/retrieval'
import { relatedPersonal } from '@aria/contracts/personal'
import { queries, items } from './recall.mjs'
import { negatives } from './negatives.mjs'
import { measure } from './metrics.mjs'

const cases = [
  ...queries.map(({ text, id, paraphrase }) => ({
    text,
    expected: [id],
    group: paraphrase ? 'paraphrase' : 'literal',
  })),
  ...negatives,
]
const bm25 = bm25Model()
const metadata = metadataModel()
for (const models of [[lexicalModel], [bm25], [metadata], [lexicalModel, bm25, metadata]]) {
  const service = createMemorySearch('draft', models)
  const rankings = []
  for (const { text } of cases) {
    const ids = (await service.search(items, text)).map((item) => item.id)
    if (models.length === 1 && models[0] === lexicalModel)
      assert.deepEqual(
        ids,
        relatedPersonal(items, text).map((hit) => hit.item.id),
      )
    rankings.push(ids)
  }
  const { hits, groups, falseShows } = measure(cases, (_, i) => rankings[i])
  console.log(models.map((m) => m.id).join('+'), {
    hits,
    literal: groups.literal.hits,
    paraphrase: groups.paraphrase.hits,
    falseShows,
  })
}
