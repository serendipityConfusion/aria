export const personalKinds = Object.freeze({
  profile: '个人资料',
  preference: '偏好',
  memory: '记忆',
  knowledge: '知识库',
  todo: '待办',
})

export const personalMaxItems = 8
export const personalMaxChars = 6000
export function withinPersonalBudget(items) {
  return items.length <= personalMaxItems && items.reduce((n, item) => n + item.text.length, 0) <= personalMaxChars
}

export const memoryPluginId = 'aria-memory'

// Local relevance ranking over decrypted items. Nothing here calls a model or
// touches the network: items stay encrypted at rest and are ranked in memory.
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase()
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const stopwords = new Set([
  '什么',
  '怎么',
  '怎样',
  '如何',
  '为什么',
  '是否',
  '可以',
  '能否',
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '这些',
  '那些',
  '一个',
  '一下',
  '现在',
  '今天',
  '明天',
  '昨天',
  '时候',
  '如果',
  '因为',
  '所以',
  '但是',
  '然后',
  '还是',
  '或者',
  '已经',
  '没有',
  '不是',
  '就是',
  '我的',
  '你的',
  '他的',
  '以及',
  '关于',
  '请问',
  '帮我',
  '一些',
  '这里',
  '那里',
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'have',
  'what',
  'when',
  'where',
  'which',
  'would',
  'could',
  'should',
  'about',
  'into',
  'your',
  'you',
  'are',
  'was',
  'were',
  'has',
  'had',
  'not',
  'but',
  'can',
  'how',
  'why',
  'who',
  'will',
  'please',
  'tell',
  'make',
  'just',
  'like',
])

// Single characters that carry no topic on their own. Bigrams touching them
// are skipped so a draft like "服务的端口" does not match unrelated text.
const particles = new Set('的了和是在我你他它们这那就也都很吗呢吧啊与及或而但并且把被给让对从到向于为以之其有没不会能要用个些'.split(''))

function words(text) {
  const out = new Set()
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike) continue
    const word = part.segment
    if (word.length >= 2 && !stopwords.has(word)) out.add(word)
  }
  // The segmenter splits some two-character words (端口 → 端/口) depending on
  // context. Character bigrams keep those words searchable from either side.
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2)
      if (stopwords.has(pair) || particles.has(pair[0]) || particles.has(pair[1])) continue
      out.add(pair)
    }
  }
  return out
}

const termCache = new WeakMap()
function itemWords(item) {
  let cached = termCache.get(item)
  if (!cached) {
    cached = words(normalize(item.text))
    termCache.set(item, cached)
  }
  return cached
}

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function queryPieces(query) {
  const text = normalize(query).trim()
  if (!text) return []
  return [...new Set(text.split(/[\s\p{P}\p{S}]+/u).filter(Boolean))]
}

function pieceScore(term, field) {
  const { raw, exact, prefix } = term
  if (!raw || !field) return 0
  if (exact) {
    if (exact.test(field)) return 10 + Math.min(raw.length, 8)
  } else if (field.includes(raw)) return 10 + Math.min(raw.length, 8)
  let best = 0
  const han = raw.match(/\p{Script=Han}+/gu)
  if (han) {
    for (const run of han) {
      if (run.length < 3) continue
      let matched = 0
      let total = 0
      for (let i = 0; i + 1 < run.length; i++) {
        total++
        if (field.includes(run.slice(i, i + 2))) matched++
      }
      if (matched && matched / total >= 0.5)
        best = Math.max(best, (matched / total) * (4 + Math.min(run.length, 6)))
    }
  }
  if (prefix?.test(field)) best = Math.max(best, 4 + Math.min(raw.length, 6))
  return best
}

function fields(item) {
  return [
    [normalize(item.text), 1],
    [normalize(item.source?.title), 0.6],
    [normalize(personalKinds[item.kind]), 0.4],
  ]
}

/**
 * Rank personal items against a search query. All query words must match for a
 * strict hit; when nothing matches every word, partial hits are returned so
 * multi-word queries still surface near matches. Open items come before done
 * todos, then higher score, then most recently updated.
 */
export function searchPersonal(items, query, options = {}) {
  const kind = options.kind ?? 'all'
  const limit = options.limit ?? 100
  const pool = items.filter((item) => kind === 'all' || item.kind === kind)
  const order = (a, b) =>
    Number(!!a.item.done) - Number(!!b.item.done) || b.score - a.score || (b.item.updated ?? 0) - (a.item.updated ?? 0)
  const terms = queryPieces(query).map((raw) => {
    const latin = /^[a-z0-9]+$/.test(raw) && raw.length >= 2
    return {
      raw,
      exact: latin ? new RegExp('(?:^|[^a-z0-9])' + escape(raw) + '(?=$|[^a-z0-9])') : null,
      prefix: latin ? new RegExp('(?:^|[^a-z0-9])' + escape(raw)) : null,
    }
  })
  if (!terms.length) return pool.map((item) => ({ item, score: 0 })).sort(order).slice(0, limit)
  const scored = pool.map((item) => {
    const searchable = fields(item)
    let score = 0
    let matched = 0
    for (const term of terms) {
      let best = 0
      for (const [text, weight] of searchable) {
        const value = pieceScore(term, text) * weight
        if (value > best) best = value
      }
      if (best > 0) {
        matched++
        score += best
      }
    }
    return { item, score, matched }
  })
  const strict = scored.filter((entry) => entry.matched === terms.length)
  const chosen = strict.length ? strict : scored.filter((entry) => entry.matched > 0)
  return chosen
    .map(({ item, score }) => ({ item, score }))
    .sort(order)
    .slice(0, limit)
}

/**
 * Find saved items related to a draft message so the composer can suggest
 * attaching them. Todos are excluded (they are only referenced manually), as
 * are already-selected and explicitly skipped items.
 */
export function relatedPersonal(items, text, options = {}) {
  const normalized = normalize(text)
  if (normalized.trim().length < 4) return []
  const exclude = new Set(options.exclude ?? [])
  const limit = options.limit ?? 3
  const minScore = options.minScore ?? 4
  const draft = words(normalized)
  const scored = []
  for (const item of items) {
    if (exclude.has(item.id) || item.kind === 'todo' || item.done) continue
    let score = 0
    for (const term of itemWords(item)) {
      if (!draft.has(term) && !(/\p{Script=Han}/u.test(term) && normalized.includes(term))) continue
      score += Math.min(term.length, 6)
    }
    if (score >= minScore) scored.push({ item, score })
  }
  return scored
    .sort((a, b) => b.score - a.score || (b.item.updated ?? 0) - (a.item.updated ?? 0))
    .slice(0, limit)
}
