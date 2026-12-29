// Only frozen synthetic sets can enter this process.
import assert from 'node:assert/strict'
import { withFragments } from './fragments.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { hybridPersonal, recallPersonal } from '@aria/contracts/personal'
import { bm25Model, createMemorySearch, lexicalModel, metadataModel } from '@aria/contracts/retrieval'
import { synthetic, evaluate, compareEvidence } from './synthetic.mjs'
import { annotated, expanded } from './annotations.mjs'
import { meetsRecallGate, measure, rankStats, scanThresholds, scoreThreshold } from './metrics.mjs'

const { values } = parseArgs({
  options: {
    transfer: { type: 'boolean' },
    bge: { type: 'string' },
    qwen: { type: 'string' },
    python: { type: 'string' },
  },
})
const { items, cases } = synthetic(values.transfer)
const batch = (pool) =>
  JSON.stringify({
    ids: items.map(({ id }) => id),
    versions: items.map(({ version }) => version),
    texts: pool.map(({ text }) => Array.from(text).slice(0, 512).join('')),
    queries: cases.map(({ text }) => text),
    raw: false,
  })
const options = { input: batch(items), encoding: 'utf8', cwd: import.meta.dirname }
function system() {
  const dir = mkdtempSync(join(tmpdir(), 'aria-m2-'))
  try {
    const binary = join(dir, 'score')
    execFileSync(
      'xcrun',
      ['swiftc', '-O', '-parse-as-library', 'Score.swift', '../src-tauri/native/macos/Memory.swift', '-o', binary],
      { cwd: import.meta.dirname },
    )
    return [items, expanded(items)].map((pool) => {
      const [revision, data] = execFileSync(binary, ['--benchmark'], { ...options, input: batch(pool) })
        .trim()
        .split('\n')
      return { revision, ...JSON.parse(data) }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function report(model, { scores, ...profile }, fixedThreshold) {
  assert.equal(scores.length, cases.length)
  for (const row of scores) {
    assert.equal(row.length, items.length)
    assert(row.every((n) => Number.isFinite(n) && Math.abs(n) <= 1.001))
  }
  const ids = (hits) => hits.map(({ item }) => item.id)
  const semantic = (_, i) =>
    items
      .map(({ id }, j) => ({ id, score: scores[i][j] }))
      .sort((a, b) => b.score - a.score)
      .map(({ id }) => id)
  const hybrid = (text, i) => ids(hybridPersonal(items, text, scores[i], { limit: items.length }))
  const display = (text, i, threshold) => ids(recallPersonal(items, text, scores[i], { threshold }))
  const sweep = values.transfer ? [] : scanThresholds(cases, display)
  const selected = values.transfer
    ? scoreThreshold(cases, display, 1)
    : sweep
        .filter((r) => r.falseShows <= 2)
        .sort(
          (a, b) =>
            Number(b.passed) - Number(a.passed) ||
            b.paraphrase - a.paraphrase ||
            b.hits - a.hits ||
            a.falseShows - b.falseShows ||
            b.threshold - a.threshold,
        )[0]
  assert(selected, 'no threshold satisfies the false display limit')
  const shown = (text, i) => display(text, i, selected.threshold)
  const summary = (rank) => {
    const { hits, groups, falseShows } = measure(cases, rank)
    return {
      hits,
      literal: groups.literal.hits,
      paraphrase: groups.paraphrase.hits,
      falseShows,
      ranks: rankStats(cases, rank, shown).paraphrase,
    }
  }
  // Force maximal similarity for all blocked rows, independent of the model.
  const exclude = ['muted', 'skipped', 'selected']
  const sample = [...exclude, 'todo', 'done', 'active'].map((id) => ({
    ...items[0],
    id,
    text: id + ' 部署端口',
    kind: id === 'todo' ? 'todo' : 'knowledge',
    done: id === 'done',
  }))
  assert.deepEqual(
    ids(
      recallPersonal(
        sample,
        '部署端口在哪里',
        sample.map(() => 1),
        { threshold: selected.threshold, exclude },
      ),
    ),
    ['active'],
  )
  // Reuse the exact same scores. Only the host's filtered, abstaining candidates
  // enter fusion, never the unconditional manual top three.
  const rowByQuery = new Map(cases.map(({ text }, i) => [text, i]))
  const columnById = new Map(items.map(({ id }, i) => [id, i]))
  const candidate = {
    id: 'local-candidate',
    access: 'local',
    search({ items: pool, query }) {
      const row = scores[rowByQuery.get(query)]
      const filtered = recallPersonal(
        pool,
        query,
        pool.map((item) => row[columnById.get(item.id)]),
        { threshold: fixedThreshold ?? selected.threshold },
      )
      return filtered.map(({ item }, i) => ({ id: item.id, version: item.version, score: filtered.length - i }))
    },
  }
  const defaultNegative = new Set()
  if (values.transfer) {
    const baseline = createMemorySearch('draft', [lexicalModel])
    for (const { text, group } of cases)
      if (group === 'none' && (await baseline.search(items, text)).length) defaultNegative.add(text)
  }
  async function combine(metadata, pool = items, fallback = false) {
    const primary = createMemorySearch('draft', [lexicalModel, bm25Model(), metadata, candidate])
    const service = fallback ? withFragments(primary, items) : primary
    const rankings = []
    const candidates = []
    for (const { text } of cases) {
      const hits = await service.search(pool, text)
      candidates.push(hits)
      const ids = hits.map((item) => item.id)
      rankings.push(ids)
      if (ids.length) {
        const next = await service.search(pool, text, { exclude: ids })
        assert(!next.some((item) => ids.includes(item.id)))
      }
    }
    const stats = evaluate(cases, rankings)
    if (values.transfer) {
      const shared = cases.filter(({ text }, i) => defaultNegative.has(text) && rankings[i].length).length
      stats.vsDefault = { shared, added: stats.falseShows - shared, removed: defaultNegative.size - shared }
    }
    return { ...stats, passed: meetsRecallGate(stats), evidence: compareEvidence(items, cases, candidates) }
  }
  const expandedAliasFusion = await combine(annotated(items, ['aliases']), expanded(items))
  const fragmentFallback = await combine(annotated(items, ['aliases']), expanded(items), true)
  // The fallback only fills empty rankings. A drop in recall indicates a regression.
  assert(fragmentFallback.evidence.hits >= expandedAliasFusion.evidence.hits)
  fragmentFallback.addedHits = fragmentFallback.evidence.hits - expandedAliasFusion.evidence.hits
  fragmentFallback.addedFalseShows = fragmentFallback.evidence.falseShows - expandedAliasFusion.evidence.falseShows
  return {
    model,
    ...(values.transfer ? { dataset: 'transfer' } : {}),
    profile,
    fusionThreshold: fixedThreshold ?? selected.threshold,
    semantic: summary(semantic),
    hybrid: summary(hybrid),
    selected,
    fusion: await combine(metadataModel()),
    aliasFusion: await combine(annotated(items, ['aliases'])),
    // Keep each run’s vector matrix fixed when expanding lexical fields.
    expandedAliasFusion,
    fragmentFallback,
    expandedFusion: await combine(metadataModel(), expanded(items)),
    labeledFusion: await combine(annotated(items)),
    excludedLeaks: 0,
    sweep,
  }
}

const reports = []
if (values.bge === undefined && values.qwen === undefined) {
  const [base, augmented] = system()
  const baseline = await report('NLEmbedding', base)
  reports.push(baseline, await report('NLEmbedding+aliases', augmented, baseline.fusionThreshold))
}
for (const name of ['bge', 'qwen']) {
  if (values[name] === undefined) continue
  assert(values[name], 'local model directory required')
  const python = values.python ? resolve(values.python) : 'python3'
  reports.push(
    await report(
      name,
      JSON.parse(execFileSync(python, ['-B', 'encode.py', name, realpathSync(values[name])], options)),
    ),
  )
}
console.log(JSON.stringify(reports, null, 2))
