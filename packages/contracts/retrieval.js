import { relatedPersonal, hybridPersonal } from './personal.js'

const hit = ({ id, version }, score) => ({ id, version, score })
const normalize = (text) => text.normalize('NFKC').toLowerCase().trim()

// Models are trusted, statically supplied implementations. No global registry
// or provider preference is shared between drafts and manual searches.
export function createMemorySearch(context, models) {
  const routes = [...models]
  const draft = context === 'draft'
  if (
    (!draft && context !== 'manual') ||
    !routes.length ||
    new Set(routes.map((m) => m.id)).size !== routes.length ||
    routes.filter((m) => m.access === 'manual-only').length > 1 ||
    routes.some(
      (m) =>
        !m.id?.trim() ||
        typeof m.search !== 'function' ||
        (m.access !== 'local' && (draft || m.access !== 'manual-only')),
    )
  )
    throw Error('INVALID_RETRIEVAL_MODEL')

  return {
    async search(items, query, { exclude = [], signal } = {}) {
      signal?.throwIfAborted()
      if (!query.trim() || (draft && normalize(query).length < 4)) return []
      const blocked = new Set(exclude)
      const pool = items.filter((item) => !blocked.has(item.id) && (!draft || (!item.done && item.kind !== 'todo')))
      if (!pool.length) return []
      const current = new Map(pool.map((item) => [item.id, item]))
      if (current.size !== pool.length) throw Error('DUPLICATE_MEMORY_ID')
      // A failed optional local model must not suppress successful lexical results.
      // Explicit manual requests propagate errors instead of retrying another recipient.
      const results = await Promise.allSettled(
        routes.map(async (model) => model.search({ items: pool, query, signal })),
      )
      signal?.throwIfAborted()
      const scores = new Map()
      for (const result of results) {
        if (result.status === 'rejected') {
          if (!draft || results.every((r) => r.status === 'rejected')) throw result.reason
          continue
        }
        const list = result.value.filter((candidate) => Number.isFinite(candidate.score))
        const seen = new Set()
        for (const { id, version } of list.sort((a, b) => b.score - a.score)) {
          const item = current.get(id)
          if (!item || version !== item.version || seen.has(id)) continue
          seen.add(id)
          // Reciprocal rank fusion avoids comparing unrelated model score scales.
          scores.set(item, (scores.get(item) ?? 0) + 1 / (60 + seen.size))
        }
      }
      const ranked = [...scores].sort((a, b) => b[1] - a[1]).map(([item]) => item)
      return draft ? ranked.slice(0, 3) : ranked
    },
  }
}

export const lexicalModel = {
  id: 'lexical',
  access: 'local',
  search: ({ items, query }) => relatedPersonal(items, query, { limit: items.length }).map((h) => hit(h.item, h.score)),
}
export const draftSearch = createMemorySearch('draft', [lexicalModel])

// Only versioned references cross the bridge. The host owns consent and loading.
export function hybridModel(id, similarity) {
  return {
    id,
    access: 'manual-only',
    async search({ items, query }) {
      const scores = await similarity(
        query,
        items.map(({ id, version }) => ({ id, version })),
      )
      return hybridPersonal(items, query, scores, { limit: items.length }).map((h, i) => hit(h.item, items.length - i))
    },
  }
}

// Keep term counts (not a set) for BM25. Index entries are keyed by immutable
// item snapshots, never by an ID shared across assistants or libraries.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
function tokens(text) {
  const terms = []
  for (const part of segmenter.segment(normalize(text))) {
    if (part.isWordLike && part.segment.length >= 2) terms.push(part.segment)
  }
  return terms
}

export function bm25Model() {
  const cache = new WeakMap()
  function document(item) {
    const previous = cache.get(item)
    if (previous?.version === item.version && previous?.text === item.text) return previous
    const words = tokens(item.text)
    const counts = new Map()
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
    const doc = { counts, length: words.length, version: item.version, text: item.text }
    cache.set(item, doc)
    return doc
  }
  return {
    id: 'bm25',
    access: 'local',
    search({ items, query }) {
      const terms = new Set(tokens(query))
      if (!terms.size || !items.length) return []
      const docs = items.map(document)
      const avg = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1
      const weights = new Map()
      for (const term of terms) {
        const df = docs.reduce((sum, d) => sum + Number(d.counts.has(term)), 0)
        if (df) weights.set(term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)))
      }
      const output = []
      for (const [i, doc] of docs.entries()) {
        let score = 0
        let matched = 0
        for (const [term, weight] of weights) {
          const tf = doc.counts.get(term)
          if (!tf) continue
          matched++
          score += (weight * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / avg))
        }
        // Abstain on a single short overlap, even when it has a high IDF.
        if (matched >= 2) output.push(hit(items[i], score))
      }
      return output
    },
  }
}

export function metadataModel(lookup = () => undefined) {
  return {
    id: 'metadata',
    access: 'local',
    search({ items, query }) {
      const text = normalize(query)
      const words = new Set(tokens(text))
      const output = []
      for (const item of items) {
        const extra = lookup({ id: item.id, version: item.version })
        const fields = [...(item.tags ?? []), ...(extra?.aliases ?? []), ...(extra?.entities ?? [])]
        let score = 0
        for (const term of new Set(fields.map(normalize))) {
          if (term.length < 2) continue
          if (/^\p{Script=Han}+$/u.test(term) ? text.includes(term) : words.has(term)) score += term.length
        }
        if (score) output.push(hit(item, score))
      }
      return output
    },
  }
}
