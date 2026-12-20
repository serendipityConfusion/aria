import { searchPersonal, relatedPersonal, hybridPersonal } from '@aria/contracts/personal'
import { items, queries, hits } from './recall.mjs'

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

function report(name, rank) {
  const literal = hits(rank, false)
  const paraphrase = hits(rank, true)
  console.log(
    name,
    'top-3',
    literal + paraphrase,
    '/',
    queries.length,
    '直接问法',
    literal,
    '/ 25，改写',
    paraphrase,
    '/ 25',
  )
  return literal + paraphrase
}

for (const [rank, minimum] of [
  [searchPersonal, 13],
  [relatedPersonal, 23],
]) {
  const score = report(rank.name, (text) => rank(items, text))
  assert(score >= minimum, rank.name + ' fell below the lexical baseline')
}
assert.equal(queries.length, 50)
assert.equal(new Set(queries.map((q) => q.text)).size, 50)
if (process.platform === 'darwin' && !process.argv.includes('--lexical')) {
  const dir = mkdtempSync(join(tmpdir(), 'aria-eval-'))
  try {
    const binary = join(dir, 'score')
    execFileSync(
      'xcrun',
      ['swiftc', '-O', '-parse-as-library', 'Score.swift', '../src-tauri/native/macos/Memory.swift', '-o', binary],
      { cwd: fileURLToPath(new URL('.', import.meta.url)) },
    )
    const input = queries.map((q) => JSON.stringify({ query: q.text, texts: items.map((i) => i.text) })).join('\n')
    const scores = execFileSync(binary, [], { input, encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
    if (process.argv.includes('--misses'))
      queries.forEach((q, index) => {
        const ranked = hybridPersonal(items, q.text, scores[index])
        if (!ranked.slice(0, 3).some((h) => h.item.id === q.id)) console.log('miss', q.text, ranked[0].item.text)
      })
    const hybrid = report('macOS NLEmbedding + lexical', (text, i) => hybridPersonal(items, text, scores[i]))
    assert(
      hybrid >= hits((text) => relatedPersonal(items, text)) + 5,
      'expected at least 10 percentage points above suggestions',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
