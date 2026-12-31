import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { amount, decimal } from '@aria/contracts/usage-cost'

function id(value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('缺少请求或题目编号')
  return value.trim()
}

// Only explicit request IDs (or a supplied receipt mapping) can join the two files.
export function reconcile(entries, runs, aliases = {}) {
  const currency = runs?.budget?.currency
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw Error('缺少批次币种')
  if (!Array.isArray(entries) || !entries.length || !Array.isArray(runs.rows) || !runs.rows.length)
    throw Error('请提供非空明细和批次')
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) throw Error('编号映射应为对象')
  const requests = new Map()
  for (const entry of entries) {
    const key = id(entry?.requestId)
    if (requests.has(key)) throw Error('导出请求编号重复')
    requests.set(key, entry)
  }
  const issues = []
  const seen = new Set()
  const receipts = new Set()
  const trials = new Set()
  let matched = 0
  for (const row of runs.rows) {
    const key = id(row?.key)
    if (trials.has(key)) throw Error('题目编号重复')
    trials.add(key)
    if (!Array.isArray(row.cost) || !row.cost.length) {
      issues.push({ key, reason: '缺少逐笔回执' })
      continue
    }
    for (const item of row.cost) {
      const receipt = id(item?.id)
      const requestId = Object.hasOwn(aliases, receipt) ? id(aliases[receipt]) : receipt
      if (seen.has(requestId) || receipts.has(receipt)) throw Error('同一请求或回执重复计入')
      seen.add(requestId)
      receipts.add(receipt)
      const entry = requests.get(requestId)
      const ref = { key, receipt, requestId }
      if (!entry) {
        issues.push({ ...ref, reason: '导出中缺少请求' })
        continue
      }
      const value = amount({ ...entry, priceSnapshot: entry.price })
      const expected = value === null ? null : decimal(value)
      if (
        !['failed', 'succeeded', 'interrupted', 'cancelled'].includes(entry.status) ||
        entry.inputTokens == null ||
        entry.outputTokens == null ||
        (entry.usageState != null && entry.usageState !== 'reported')
      ) {
        issues.push({ ...ref, reason: '用量不完整' })
      } else if (expected === null) {
        issues.push({ ...ref, reason: '缺少单价或数据无效' })
      } else if (entry.price.currency !== currency) {
        issues.push({ ...ref, reason: '币种不同' })
      } else if (entry.estimatedCost !== expected) {
        issues.push({ ...ref, reason: '导出金额与用量、单价不符', expected })
      } else if (typeof item.amount !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,9})?$/.test(item.amount)) {
        issues.push({ ...ref, reason: '回执金额未知或格式无效', expected })
      } else if (item.amount.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') !== expected) {
        issues.push({ ...ref, reason: '回执金额不符', expected, recorded: item.amount })
      } else matched++
    }
  }
  for (const requestId of requests.keys())
    if (!seen.has(requestId)) issues.push({ requestId, reason: '批次中缺少回执' })
  for (const receipt of Object.keys(aliases))
    if (!receipts.has(receipt)) issues.push({ receipt, reason: '未使用的编号映射' })
  return { consistent: issues.length === 0, currency, matched, issues }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = process.argv.slice(2)
    if (files.length < 2 || files.length > 3)
      throw Error('用法 pnpm eval:usage aria-usage.json runs.json [aliases.json]')
    const data = []
    for (const file of files) {
      const raw = await readFile(file, 'utf8')
      data.push(JSON.parse(raw))
    }
    const report = reconcile(...data)
    console.log(JSON.stringify(report, null, 2))
    if (!report.consistent) process.exitCode = 1
  } catch (e) {
    console.error(e instanceof SyntaxError || e.code ? '无法读取文件或 JSON 格式无效' : e.message)
    process.exitCode = 2
  }
}
