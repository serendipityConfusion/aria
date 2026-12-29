export function measure(cases, rank) {
  const groups = {
    literal: { total: 0, hits: 0 },
    paraphrase: { total: 0, hits: 0 },
    none: { total: 0, falseShows: 0 },
  }
  cases.forEach(({ text, expected, group }, index) => {
    const top = rank(text, index).slice(0, 3)
    const stats = groups[group]
    stats.total++
    if (expected.length) stats.hits += Number(top.some((id) => expected.includes(id)))
    else stats.falseShows += Number(top.length > 0)
  })
  return {
    positives: groups.literal.total + groups.paraphrase.total,
    hits: groups.literal.hits + groups.paraphrase.hits,
    negatives: groups.none.total,
    falseShows: groups.none.falseShows,
    groups,
  }
}

export function rankStats(cases, rank, displayed) {
  const empty = () => ({
    total: 0,
    top1: 0,
    top3: 0,
    top5: 0,
    top10: 0,
    fourthToTenth: 0,
    beyondTen: 0,
    filtered: 0,
    shown: 0,
  })
  const groups = { literal: empty(), paraphrase: empty() }
  cases.forEach(({ text, expected, group }, index) => {
    if (!expected.length) return
    const stats = groups[group]
    stats.total++
    const pos = rank(text, index).findIndex((id) => expected.includes(id)) + 1
    for (const k of [1, 3, 5, 10]) if (pos > 0 && pos <= k) stats['top' + k]++
    if (pos > 3 && pos <= 10) stats.fourthToTenth++
    if (pos > 10 || !pos) stats.beyondTen++
    const shown = displayed(text, index)
      .slice(0, 3)
      .some((id) => expected.includes(id))
    if (shown) stats.shown++
    else if (pos > 0 && pos <= 3) stats.filtered++
  })
  return groups
}

const key = (text) =>
  typeof text === 'string'
    ? text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\p{P}\s]+/gu, '')
    : ''

export function validateHoldout(data, dev) {
  if (
    !Array.isArray(data?.items) ||
    !data.items.length ||
    data.items.length > 2000 ||
    !Array.isArray(data.cases) ||
    !data.cases.length
  )
    throw Error('留出集缺少 items 或 cases')
  const targets = new Set(dev.items.map((i) => i.id))
  const used = new Set([...dev.items, ...dev.cases].map((row) => key(row.text)))
  const ids = new Set()
  for (const item of data.items) {
    const text = key(item?.text)
    if (
      !text ||
      item.text.length > 6000 ||
      (item.tags !== undefined && (!Array.isArray(item.tags) || item.tags.some((tag) => typeof tag !== 'string'))) ||
      used.has(text) ||
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      ids.has(item.id) ||
      targets.has(item.id)
    )
      throw Error('留出集条目无效或与开发集重复')
    ids.add(item.id)
    used.add(text)
  }
  for (const row of data.cases) {
    const text = key(row?.text)
    if (!text || Array.from(row.text).length > 512 || used.has(text)) throw Error('留出集问题无效或重复')
    used.add(text)
    if (
      !['literal', 'paraphrase', 'none'].includes(row.group) ||
      !Array.isArray(row.expected) ||
      (row.group === 'none') !== !row.expected.length ||
      row.expected.some((id) => !ids.has(id))
    )
      throw Error('留出集分组或期望答案无效')
  }
}

export function meetsRecallGate({ hits, positives, negatives, falseShows, groups: { literal, paraphrase } }) {
  return (
    hits / positives >= 0.8 &&
    literal.hits / literal.total >= 0.88 &&
    paraphrase.hits / paraphrase.total >= 0.6 &&
    falseShows / negatives <= 0.1
  )
}

export function scoreThreshold(cases, rank, threshold) {
  const stats = measure(cases, (text, index) => rank(text, index, threshold))
  const {
    hits,
    falseShows,
    groups: { literal, paraphrase },
  } = stats
  return {
    threshold,
    hits,
    literal: literal.hits,
    paraphrase: paraphrase.hits,
    falseShows,
    passed: meetsRecallGate(stats),
  }
}
export function scanThresholds(cases, rank) {
  return Array.from({ length: 21 }, (_, step) => scoreThreshold(cases, rank, step / 20))
}
