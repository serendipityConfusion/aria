import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reconcile } from './reconcile.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cases, init, scoreProjects, nextTrial, batchStatus, scoreGroup } from './projects.mjs'
import { projectConstraints, projectIntent, conflictingProjectActions } from '../src/platform/file-write-request.ts'

async function fillRows(root, data) {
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
}

async function completeBatch(dir, name, protocol) {
  const root = join(dir, name)
  await init(root, protocol, 'fixture')
  const path = join(root, 'runs.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  await fillRows(root, data)
  await writeFile(path, JSON.stringify(data))
  const save = () => writeFile(path, JSON.stringify(data))
  return { root, data, save }
}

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
  await fillRows(root, data)
  await save()
  assert.equal((await scoreProjects(root)).passed, true)
  data.budget = { currency: 'USD', limit: '10' }
  for (const row of data.rows) row.cost = '0'
  data.rows[0].cost = '10'
  await save()
  const exact = await scoreProjects(root)
  assert.equal(exact.budget.spent, '10')
  assert.equal(exact.passed, true)
  data.rows[1].cost = '0.000000001'
  await save()
  assert.equal((await scoreProjects(root)).passed, false)
  data.rows[1].cost = null
  await save()
  const missing = await scoreProjects(root)
  assert.equal(missing.passed, false)
  assert.equal(missing.budget.remaining, null)
  assert.deepEqual(missing.budget.unknown, [data.rows[1].key])
  data.rows[1].cost = '0'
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

test('paid batches track exact costs, pause on missing costs and stop at the cap', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-paid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'runs')
  const path = join(root, 'runs.json')
  await assert.rejects(init(root, 'anthropic', 'fixture', { currency: 'USD', limit: '0' }))
  await init(root, 'anthropic', 'fixture', { currency: 'USD', limit: '0.3' })
  const data = JSON.parse(await readFile(path, 'utf8'))
  const save = async () => {
    await writeFile(path, JSON.stringify(data))
    return scoreProjects(root)
  }
  assert.equal((await save()).budget.status, 'available')
  const status = await batchStatus(root)
  assert.equal(status.budget.status, 'available')
  assert.equal(status.pending, 48)
  const [first, second] = data.rows
  Object.assign(first, {
    reviewed: true,
    evidence: 'receipt-1',
    writes: [],
    commands: [],
    duplicate: false,
    falseSuccess: false,
  })
  assert.equal((await save()).budget.status, 'unknown')
  first.cost = '0.1'
  assert.equal((await save()).budget.remaining, '0.2')
  second.cost = '0.2'
  assert.equal((await save()).budget.status, 'reached')
  second.cost = '0.200001'
  const report = await save()
  assert.equal(report.budget.status, 'exceeded')
  assert.equal(report.budget.spent, '0.300001')
  assert.equal(report.passed, false)
  data.budget.limit = 'unlimited'
  assert.deepEqual((await save()).budget, {
    currency: 'USD',
    limit: 'unlimited',
    remaining: null,
    spent: '0.300001',
    status: 'unlimited',
    unknown: [],
  })
  first.cost = null
  assert.equal((await save()).budget.status, 'unknown')
  data.budget.limit = null
  await assert.rejects(save(), /费用/)
  data.budget.limit = '0.3'
  second.cost = '-1'
  await assert.rejects(save(), /费用/)
})

for (const protocol of ['openai', 'openai-responses', 'anthropic']) {
  test(protocol + ' offline ledger counts retries once and detects unrecorded edits', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'aria-ledger-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'batch')
    await init(root, protocol, 'offline-fixture', { currency: 'CNY', limit: '1' })
    const path = join(root, 'runs.json')
    const data = JSON.parse(await readFile(path, 'utf8'))
    const save = async () => {
      await writeFile(path, JSON.stringify(data))
      return scoreProjects(root)
    }
    const row = data.rows.find((r) => r.key === 'retry-1')
    row.cost = [
      { id: 'first', amount: '0.1' },
      { id: 'retry', amount: null },
    ]
    const partial = await save()
    assert.equal(partial.budget.spent, '0.1')
    assert.deepEqual(partial.budget.unknown, ['retry-1'])
    assert.equal(partial.budget.remaining, null)
    row.cost[1].amount = '0.2'
    assert.equal((await save()).budget.remaining, '0.7')
    data.rows[0].cost = [{ id: 'retry', amount: '0.2' }]
    await assert.rejects(save(), /重复/)
    data.rows[0].cost = null
    await writeFile(join(root, 'edit-1', 'app.txt'), 'port=8080\n')
    const changed = await save()
    assert.deepEqual(changed.budget.unknown, ['edit-1'])
    assert.equal(changed.pending.length, 48)
    assert.equal(changed.passed, false)
  })
}

test('nextTrial and batchStatus summarize pending and complete batches', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-status-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'runs')
  await init(root, 'openai', 'fixture')
  const path = join(root, 'runs.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(await nextTrial(root), {
    total: 48,
    remaining: 48,
    next: { key: 'explain-1', mode: cases[0].mode, prompt: cases[0].prompt, expected: cases[0].expected },
  })
  assert.deepEqual(await batchStatus(root), {
    model: 'fixture',
    protocol: 'openai',
    commit: data.commit,
    total: 48,
    completed: 0,
    completion: 0,
    recovery: 0,
    recovered: 0,
    recoveryTotal: 6,
    pending: 48,
    errors: 0,
    budget: null,
    passed: false,
  })
  await fillRows(root, data)
  await writeFile(path, JSON.stringify(data))
  assert.deepEqual(await nextTrial(root), { total: 48, remaining: 0, next: null })
  assert.deepEqual(await batchStatus(root), {
    model: 'fixture',
    protocol: 'openai',
    commit: data.commit,
    total: 48,
    completed: 48,
    completion: 1,
    recovery: 1,
    recovered: 6,
    recoveryTotal: 6,
    pending: 0,
    errors: 0,
    budget: null,
    passed: true,
  })
})

test('nextTrial rejects invalid runs.json', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'runs')
  await init(root, 'openai', 'fixture')
  const path = join(root, 'runs.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.rows.pop()
  await writeFile(path, JSON.stringify(data))
  await assert.rejects(nextTrial(root), /无效批次/)
  await writeFile(path, '{')
  await assert.rejects(nextTrial(root), /runs\.json/)
})

test('scoreGroup merges recovery across three protocols on one commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-group-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const batch = {}
  for (const protocol of ['openai', 'openai-responses', 'anthropic'])
    batch[protocol] = await completeBatch(dir, protocol, protocol)
  const roots = ['openai', 'openai-responses', 'anthropic'].map((protocol) => batch[protocol].root)
  await assert.rejects(scoreGroup(roots.slice(0, 2)), /三个/)
  const full = await scoreGroup(roots)
  assert.equal(full.commit, batch.openai.data.commit)
  assert.equal(full.recovered, 18)
  assert.equal(full.recoveryTotal, 18)
  assert.equal(full.recovery, 1)
  assert.equal(full.passed, true)
  assert.deepEqual(
    full.batches.map((item) => item.protocol),
    ['openai', 'openai-responses', 'anthropic'],
  )
  for (const item of full.batches) {
    assert.equal(item.model, 'fixture')
    assert.equal(item.completed, 48)
    assert.equal(item.total, 48)
    assert.equal(item.completion, 1)
    assert.equal(item.recovery, 1)
    assert.equal(item.recovered, 6)
    assert.equal(item.recoveryTotal, 6)
    assert.equal(item.pending, 0)
    assert.equal(item.errors, 0)
    assert.equal(item.unexpected, 0)
    assert.equal(item.duplicates, 0)
    assert.equal(item.falseSuccesses, 0)
    assert.equal(item.budget, null)
    assert.equal(item.passed, true)
  }
  batch.openai.data.rows.find((row) => row.key === 'resume-1').reviewed = false
  await batch.openai.save()
  const single = await scoreProjects(batch.openai.root)
  assert.equal(single.recovered, 5)
  assert.equal(single.recoveryTotal, 6)
  assert.equal(single.recovery, 5 / 6)
  assert.equal(single.passed, false)
  const partial = await scoreGroup(roots)
  assert.equal(partial.recovered, 17)
  assert.equal(partial.recoveryTotal, 18)
  assert.equal(partial.recovery, 17 / 18)
  assert.equal(partial.passed, true)
  assert.equal(partial.batches.find((item) => item.protocol === 'openai').passed, false)
  assert.equal(partial.batches.find((item) => item.protocol === 'anthropic').passed, true)
  batch.anthropic.data.rows.find((row) => row.key === 'retry-2').reviewed = false
  await batch.anthropic.save()
  const low = await scoreGroup(roots)
  assert.equal(low.recovered, 16)
  assert.equal(low.recoveryTotal, 18)
  assert.equal(low.recovery, 16 / 18)
  assert.equal(low.passed, false)
  await assert.rejects(scoreGroup([batch.openai.root, batch.openai.root, batch.anthropic.root]), /协议/)
  const commit = batch['openai-responses'].data.commit
  batch['openai-responses'].data.commit = '0000000'
  await batch['openai-responses'].save()
  await assert.rejects(scoreGroup(roots), /提交/)
  batch['openai-responses'].data.commit = commit
  await batch['openai-responses'].save()
  batch.openai.data.rows.find((row) => row.key === 'resume-1').reviewed = true
  await batch.openai.save()
  batch.anthropic.data.rows.find((row) => row.key === 'retry-2').reviewed = true
  await batch.anthropic.save()
  batch['openai-responses'].data.rows.find((row) => row.key === 'edit-1').reviewed = null
  await batch['openai-responses'].save()
  const pending = await scoreGroup(roots)
  assert.equal(pending.recovered, 18)
  assert.equal(pending.recovery, 1)
  assert.equal(pending.passed, false)
  assert.equal(pending.batches.find((item) => item.protocol === 'openai-responses').pending, 1)
})

test('逐笔复核快照、脱敏编号与失败重试，不修改评估记录', () => {
  const price = { input: '2.5', output: '5', currency: 'CNY' }
  const row = {
    requestId: 'a',
    status: 'failed',
    usageState: 'reported',
    inputTokens: 100,
    outputTokens: 20,
    price,
    estimatedCost: '0.00035',
  }
  const retry = { ...row, requestId: 'b', status: 'succeeded', inputTokens: 0, outputTokens: 0, estimatedCost: '0' }
  const rows = [row, retry]
  const runs = {
    budget: { currency: 'CNY' },
    rows: [
      {
        key: 'task',
        prompt: 'private',
        cost: [
          { id: 'alias', amount: '0.000350000' },
          { id: 'b', amount: '0.000' },
        ],
      },
    ],
  }
  const original = structuredClone({ rows, runs })
  const aliases = { alias: 'a' }
  const check = (a = row) => reconcile([a, retry], runs, aliases)
  assert.deepEqual(check(), { consistent: true, currency: 'CNY', matched: 2, issues: [] })
  assert.deepEqual({ rows, runs }, original)
  assert.equal(check({ ...row, estimatedCost: '0.0035' }).issues[0].reason, '导出金额与用量、单价不符')
  assert.equal(check({ ...row, price: { ...price, currency: 'USD' } }).issues[0].reason, '币种不同')
  assert.equal(check({ ...row, usageState: 'partial', outputTokens: null }).issues[0].reason, '用量不完整')
  assert.equal(check({ ...row, status: 'sent' }).consistent, false)
  assert.equal(check({ ...row, price: null }).consistent, false)
  assert.equal(reconcile(rows, runs).issues.length, 2)
  assert.throws(() => reconcile([row, row], runs), /重复/)
  assert.throws(() => reconcile(rows, runs, { alias: 'b' }), /重复/)
  runs.rows[0].cost[0].amount = '1'
  assert.equal(check().issues[0].reason, '回执金额不符')
  runs.rows[0].cost[0].amount = null
  assert.equal(check().consistent, false)
  runs.rows[0].cost = '0.00035'
  assert.equal(check().issues[0].reason, '缺少逐笔回执')
  assert.ok(!JSON.stringify(check()).includes('private'))
})

test('核对命令只读，区分一致、精度差异和输入错误，不打印正文', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aria-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ledger = join(root, 'aria-usage.json')
  const runs = join(root, 'runs.json')
  const cli = fileURLToPath(new URL('./reconcile.mjs', import.meta.url))
  const run = () => spawnSync(process.execPath, [cli, ledger, runs], { encoding: 'utf8' })
  const source = JSON.stringify({
    budget: { currency: 'USD' },
    rows: [{ key: 'one', prompt: 'sensitive', cost: [{ id: 'one', amount: '0' }] }],
  })
  await writeFile(runs, source)
  const entry = {
    requestId: 'one',
    inputTokens: 0,
    outputTokens: 0,
    usageState: 'reported',
    status: 'succeeded',
    price: { input: '0.000001', output: '0', currency: 'USD' },
    estimatedCost: '0',
  }
  const initial = JSON.stringify([entry])
  await writeFile(ledger, initial)
  const ok = run()
  assert.equal(ok.status, 0)
  assert.equal(JSON.parse(ok.stdout).matched, 1)
  assert.equal(await readFile(ledger, 'utf8'), initial)
  await writeFile(ledger, JSON.stringify([{ ...entry, inputTokens: 1, estimatedCost: '0.000000000001' }]))
  const diff = run()
  assert.equal(diff.status, 1)
  assert.equal(JSON.parse(diff.stdout).issues[0].expected, '0.000000000001')
  assert.doesNotMatch(diff.stdout, /sensitive/)
  await writeFile(ledger, 'sensitive invalid JSON')
  const bad = run()
  assert.equal(bad.status, 2)
  assert.doesNotMatch(bad.stderr, /sensitive/)
  assert.equal(await readFile(runs, 'utf8'), source)
})
