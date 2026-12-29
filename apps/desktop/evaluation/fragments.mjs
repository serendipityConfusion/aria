// Offline only. Match within one frozen alias, never across unrelated labels.
// A short topic alone is insufficient: require a third character or a
// reordered action and object with a distinctive object character.
import { createMemorySearch } from '@aria/contracts/retrieval'
import { labels } from './annotations.mjs'

// A verb may move after its object in an informal question. Arbitrary
// reversal also matches unrelated words such as 上海 and 海上.
const action = /^[买卖订租借还交取领寄送收存放找查换修洗做写发开关办缴付装带选用]$/
export function fragmentModel(items, rows = labels(items)) {
  const byId = new Map(items.map(({ id, version, text }, i) => [id, { version, text, aliases: rows[i][0].split(' ') }]))
  const owners = new Map()
  for (const [id, { aliases }] of byId) {
    for (const char of new Set(aliases.join(''))) owners.set(char, owners.has(char) ? null : id)
  }

  function matches({ id, version }, pairs) {
    const row = byId.get(id)
    if (!row || row.version !== version) return false
    return pairs.some(({ a, b, context }) => {
      const unique = owners.get(a) === id || owners.get(b) === id
      if (!unique || !(row.text.includes(a) || row.text.includes(b))) return false
      return row.aliases.some((alias) => {
        if (!alias.includes(a) || !alias.includes(b)) return false
        if (owners.get(a) === id && action.test(b) && alias.startsWith(b + a) && row.text.includes(a)) return true
        return [...alias].some((ch) => ch !== a && ch !== b && context.includes(ch))
      })
    })
  }
  return {
    id: 'alias-fragment',
    access: 'local',
    search({ items: pool, query }) {
      const text = query.normalize('NFKC')
      const pairs = []
      for (const clause of text.split(/[，,。!?;、\n]/))
        for (const m of clause.matchAll(/(?=(\p{Script=Han})(\p{Script=Han}))/gu)) {
          const [, a, b] = m
          if (a !== b) pairs.push({ a, b, context: clause.slice(Math.max(0, m.index - 4), m.index + 6) })
        }
      const hits = pool.filter((item) => matches(item, pairs))
      return hits.length === 1 ? hits.map(({ id, version }) => ({ id, version, score: 1 })) : []
    },
  }
}

export function withFragments(primary, originals) {
  const fallback = createMemorySearch('draft', [fragmentModel(originals)])
  return {
    async search(pool, query, options) {
      const hits = await primary.search(pool, query, options)
      return hits.length ? hits : fallback.search(pool, query, options)
    },
  }
}
