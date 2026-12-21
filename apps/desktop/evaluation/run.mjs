import { searchPersonal, relatedPersonal, hybridPersonal, recallPersonal } from '@aria/contracts/personal'
import { items, queries } from './recall.mjs'
import { negatives } from './negatives.mjs'
import { measure, rankStats, validateHoldout, scanThresholds } from './metrics.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir, release } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'

const { values: opts } = parseArgs({
  options: {
    holdout: { type: 'string' },
    lexical: { type: 'boolean' },
    ranks: { type: 'boolean' },
    misses: { type: 'boolean' },
  },
})
const dev = {
  items,
  cases: [
    ...queries.map((q) => ({ text: q.text, expected: [q.id], group: q.paraphrase ? 'paraphrase' : 'literal' })),
    ...negatives,
  ],
}
const cwd = fileURLToPath(new URL('.', import.meta.url))
function readHoldout(path) {
  const local = realpathSync(path)
  const rel = relative(realpathSync(join(cwd, '../../..')), local)
  if (!rel.startsWith('../') && !isAbsolute(rel)) throw Error('留出集必须存放在仓库外')
  let value
  try {
    value = JSON.parse(readFileSync(local, 'utf8'))
  } catch {
    throw Error('留出集 JSON 读取失败')
  }
  validateHoldout(value, dev)
  return value
}
const holdout = opts.holdout !== undefined
const { items: pool, cases } = holdout ? readHoldout(opts.holdout) : dev
const ids = (hits) => hits.map((hit) => hit.item.id)
const ratio = (n, d) => (d ? n + '/' + d : '样本不足')
function report(name, rank) {
  const {
    hits,
    positives,
    groups: { literal, paraphrase },
    falseShows,
    negatives,
  } = measure(cases, rank)
  console.log(
    name,
    'Top-3',
    ratio(hits, positives),
    '直接问法',
    ratio(literal.hits, literal.total),
    '改写',
    ratio(paraphrase.hits, paraphrase.total),
    '无关误推荐',
    ratio(falseShows, negatives),
  )
  return hits
}
console.log(holdout ? '留出集' : '开发集', process.platform, release(), process.version, 'ICU', process.versions.icu)
const search = report('searchPersonal', (text) => ids(searchPersonal(pool, text)))
const related = report('relatedPersonal', (text) => ids(relatedPersonal(pool, text)))
if (!holdout) {
  assert.equal(queries.length, 50)
  assert(negatives.length >= 20)
  const sample = [
    ...['muted', 'skipped', 'selected', 'active'].map((id) => ({ ...items[0], id, text: id + ' 部署端口' })),
    { ...items[0], id: 'todo', text: '待办 部署端口', kind: 'todo' },
    { ...items[0], id: 'done', text: '完成 部署端口', done: true },
  ]
  for (const rank of [relatedPersonal, recallPersonal]) {
    const options = { exclude: ['muted', 'skipped', 'selected'] }
    const query = '部署端口在哪里'
    const hits =
      rank === relatedPersonal
        ? rank(sample, query, options)
        : rank(
            sample,
            query,
            sample.map(() => 1),
            options,
          )
    const errors = hits.filter((h) => h.item.id !== 'active').length
    console.log(rank.name, '排除项泄漏', errors, '/ 5')
    assert.deepEqual(ids(hits), ['active'])
  }
  assert.equal(new Set(cases.map((q) => q.text)).size, cases.length)
  assert(search >= 13, 'searchPersonal fell below the lexical baseline')
  assert(related >= 23, 'relatedPersonal fell below the lexical baseline')
}
if (process.platform === 'darwin' && !opts.lexical) {
  const dir = mkdtempSync(join(tmpdir(), 'aria-eval-'))
  try {
    const binary = join(dir, 'score')
    execFileSync(
      'xcrun',
      ['swiftc', '-O', '-parse-as-library', 'Score.swift', '../src-tauri/native/macos/Memory.swift', '-o', binary],
      { cwd },
    )
    const texts = pool.map((item) => Array.from(item.text).slice(0, 512).join(''))
    const vectors = (questions, raw = false) => {
      const input = JSON.stringify({ texts, queries: questions, raw })
      const [revision, ...lines] = execFileSync(binary, [], { input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
        .trim()
        .split('\n')
      assert.equal(lines.length, cases.length)
      return { revision, scores: lines.map((line) => JSON.parse(line)) }
    }
    const questions = cases.map((row) => row.text)
    const { revision, scores } = vectors(questions)
    console.log('macOS NLEmbedding 中文 revision', revision)
    const hybrid = (text, i) => ids(hybridPersonal(pool, text, scores[i], { limit: pool.length }))
    const result = report('hybridPersonal', hybrid)
    // Evaluation only. No runtime threshold has passed the release criteria.
    const recall = (text, i, threshold = 1) => ids(recallPersonal(pool, text, scores[i], { threshold }))
    report('recallPersonal（离线，阈值 1）', recall)
    if (!holdout) {
      assert(result >= related + 5, 'expected at least 10 percentage points above suggestions')
      if (opts.misses)
        cases.forEach(({ text, expected }, i) => {
          if (
            expected.length &&
            !hybrid(text, i)
              .slice(0, 3)
              .some((id) => expected.includes(id))
          )
            console.log('miss', text)
        })
      const sweep = scanThresholds(cases, recall)
      const best = sweep
        .filter((row) => row.falseShows <= 2)
        .sort((a, b) => b.paraphrase - a.paraphrase || b.hits - a.hits || a.falseShows - b.falseShows)[0]
      console.log('负例达标的最佳阈值', best ?? '无')
      if (!sweep.some((row) => row.passed)) console.log('未达到建议验收线，保留现有词法建议。')
      if (opts.ranks) {
        console.table(sweep)
        const semantic = (_, i) =>
          pool
            .map((item, index) => ({ id: item.id, score: scores[i][index] }))
            .sort((a, b) => b.score - a.score)
            .map((row) => row.id)
        for (const [name, rank] of [
          ['semantic', semantic],
          ['hybrid', hybrid],
        ]) {
          console.log(name, '过滤前名次及候选建议实际展示结果')
          console.table(rankStats(cases, rank, recall))
        }
        // Isolate the ranking effect before applying the confidence cutoff.
        report('RRF（过滤前）', (text, i) => {
          const lexical = ids(relatedPersonal(pool, text, { limit: pool.length, minScore: 1 }))
          const ranks = new Map(lexical.map((id, n) => [id, n + 1]))
          const score = (id, n) => 1 / (60 + n) + (ranks.has(id) ? 1 / (60 + ranks.get(id)) : 0)
          return semantic(text, i)
            .map((id, n) => ({ id, score: score(id, n + 1) }))
            .sort((a, b) => b.score - a.score)
            .map((row) => row.id)
        })
        for (const [name, variant] of [
          ['原文', vectors(questions, true)],
          ['去通用问句', vectors(questions.map(stripQuestion))],
        ]) {
          assert.equal(variant.revision, revision)
          report(name + '混合（过滤前）', (text, i) => ids(hybridPersonal(pool, text, variant.scores[i])))
          report(name + '建议（阈值 1）', (text, i) =>
            ids(recallPersonal(pool, text, variant.scores[i], { threshold: 1 })),
          )
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The draft and its lexical terms never change. Keep negatives, numbers
// and entities intact in this development-only embedding experiment.
function stripQuestion(text) {
  return (
    text
      .replace(/^(?:请问|请告诉我|帮我|我想知道)/u, '')
      .replace(/(?:什么(?:时候|时间)?|哪里|哪些|怎么|如何|多少|几[点号]|哪[儿里]|啥|吗|呢|了)?[？?]$/u, '')
      .trim() || text
  )
}
