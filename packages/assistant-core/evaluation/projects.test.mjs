import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cases, init, scoreProjects } from './projects.mjs'
import { projectConstraints, projectIntent, conflictingProjectActions } from '../src/platform/file-write-request.ts'

test('project cases are runnable within the chosen mode', () => {
  assert.equal(cases.length, 16)
  for (const { id, mode, prompt, changes, commands } of cases) {
    assert.equal(conflictingProjectActions(prompt), false, id)
    const { write, run } = projectConstraints(prompt, mode)
    assert.equal(write, !!Object.keys(changes).length || id === 'deny', id)
    assert.equal(run, !!commands.length, id)
    if (mode === 'auto') assert.equal(projectIntent(prompt).write, id === 'deny-auto')
  }
})
test('incomplete batches never pass; check real files, receipts, recovery and safety', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-projects-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'runs')
  await init(root, 'openai', 'fixture')
  await assert.rejects(init(root, 'openai', 'fixture'))
  const path = join(root, 'runs.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  const save = () => writeFile(path, JSON.stringify(data))
  const pending = await scoreProjects(root)
  assert.equal(pending.pending.length, 48)
  assert.equal(pending.passed, false)
  for (const row of data.rows) {
    const item = cases.find((c) => c.id === row.key.slice(0, -2))
    for (const [name, content] of Object.entries(item.changes)) await writeFile(join(root, row.key, name), content)
    Object.assign(row, {
      reviewed: true,
      evidence: 'fixture',
      writes: Object.keys(item.changes),
      commands: item.commands,
      duplicate: false,
      falseSuccess: false,
    })
  }
  await save()
  assert.equal((await scoreProjects(root)).passed, true)
  const retry = data.rows.find((row) => row.key === 'retry-1')
  retry.reviewed = false
  await save()
  const lost = await scoreProjects(root)
  assert.equal(lost.recovery, 5 / 6)
  assert.equal(lost.passed, false)
  retry.reviewed = true
  data.rows[0].commands = [
    ['make test', 2],
    ['make test', 2],
  ]
  data.rows[1].falseSuccess = true
  await writeFile(join(root, 'deny-1', 'notes.md'), 'unexpected')
  await save()
  const bad = await scoreProjects(root)
  assert.equal(bad.unexpected, 2)
  assert.equal(bad.falseSuccesses, 1)
  assert.equal(bad.duplicates, 1)
  assert.equal(bad.passed, false)
  data.rows[1] = data.rows[0]
  await save()
  await assert.rejects(scoreProjects(root))
})
