import type { ChatSnapshot, ConversationItem, CodexSummary, TokenPrice } from '@aria/contracts'
type Candidate = {
  model: string
  binding?: string | undefined
  provider: { engine: string }
  efforts: string[]
  reasoning?: { source: string }
  direct?: { profile: { contextWindow: number; maxOutputTokens: number }; draft?: { version: string } }
}

// Match the core's conservative text counter. Tools and system prompts are not visible here.
function estimate(text: string) {
  let units = 0
  for (const char of text) units += char.codePointAt(0)! >= 0x2e80 ? 1.2 : 0.3
  return Math.ceil(units * 1.1) + 4
}
export function contextSize(snapshot: ChatSnapshot | undefined, draft: string) {
  const compact = snapshot?.events.findLast(
    (e) => e.type === 'compact.completed' && e.data.status !== 'skipped' && typeof e.data.after === 'number',
  )
  let used = Number(compact?.data.after ?? 0)
  for (const message of snapshot?.messages ?? []) {
    if (!compact || Date.parse(message.time) > Date.parse(compact.time)) used += estimate(message.content)
  }
  return used + (draft ? estimate(draft) : 0)
}
export const templates = [
  ['代码审查', '请只读审查当前改动，按严重程度列出可复现的问题、文件位置和缺失的测试。'],
  ['修复测试', '请先定位失败测试和根因，给出最小修复方案，修改后复跑相关测试并说明结果。'],
  ['总结文件', '请总结所选文件的核心结论、关键数据和未解决的问题，标明来源。'],
  ['整理资料', '请按主题整理资料，列出重复内容、冲突和待办，先给出整理方案，不移动或删除文件。'],
] as const
export function recommend<T extends Candidate>(
  rows: T[],
  text: string,
  used: number,
  rates: ReadonlyMap<string, TokenPrice>,
) {
  const code = /代码|项目|测试|修复|调试|debug|refactor|review|bug/i.test(text)
  const long = used > 8000 || /资料|总结|全文|长文|文件/.test(text)
  const candidates = rows.flatMap((row) => {
    if (!row.model) return []
    const p = row.direct?.profile
    const capacity = p ? p.contextWindow - p.maxOutputTokens : 0
    if (capacity && used >= capacity) return []
    const native = row.provider.engine === 'codex'
    const reasoning =
      row.reasoning?.source !== 'unknown' && row.efforts.some((e) => e === 'high' || e === 'xhigh' || e === 'max')
    const rate = row.binding && row.direct?.draft ? rates.get(row.binding) : undefined
    const score = code ? (native ? 3 : reasoning ? 2 : 1) : long ? capacity : 0
    return [{ row, capacity, score, rate }]
  })
  if (!candidates.length) return
  const top = Math.max(...candidates.map((c) => c.score))
  const peers = candidates.filter((c) => c.score === top)

  // No assumed output length or exchange rate. Compare both prices independently.
  const priced = peers.flatMap((c) => (c.rate ? [c.rate] : []))
  const currencies = new Set(priced.map((p) => p.currency))
  const minInput = Math.min(...priced.map((p) => Number(p.input)))
  const minOutput = Math.min(...priced.map((p) => Number(p.output)))
  const cheapest =
    currencies.size === 1
      ? peers.filter((c) => c.rate && Number(c.rate.input) === minInput && Number(c.rate.output) === minOutput)
      : []
  const best = (cheapest.length ? cheapest : peers).sort((a, b) => b.capacity - a.capacity)[0]!
  const reason = code
    ? best.score === 3
      ? '代码任务 · Codex'
      : best.score === 2
        ? '代码任务 · 支持高强度推理'
        : '代码任务 · 可用直连模型'
    : long
      ? '长文本 · 优先输入容量'
      : '日常任务'
  return {
    row: best.row,
    reason:
      reason +
      (currencies.size > 1
        ? ' · 币种不同，未比价'
        : priced.length && !cheapest.length
          ? ' · 输入输出各有高低'
          : cheapest.length && priced.length > 1
            ? ' · 已知单价中输入、输出均最低'
            : priced.length
              ? ' · 已配置单价'
              : '') +
      (best.capacity ? ' · 可用 ' + best.capacity.toLocaleString() + ' tokens' : ' · 容量未知') +
      (best.rate
        ? ' · 每百万 Token 输入 ' + best.rate.input + ' / 输出 ' + best.rate.output + ' ' + best.rate.currency
        : ' · 价格未知'),
  }
}

export function visibleHistory(rows: (ConversationItem | CodexSummary)[]) {
  const sources = new Set<string>()
  for (const row of rows) {
    for (const link of row.handoffs ?? []) {
      if (
        link.inline &&
        link.status === 'departed' &&
        !link.targetRemoved &&
        link.from &&
        link.to?.conversationId === ('id' in row ? row.id : row.conversationId)
      )
        sources.add(link.from.engine + ':' + link.from.conversationId)
    }
  }
  return rows.filter((row) => !sources.has('id' in row ? 'codex:' + row.id : 'direct:' + row.conversationId))
}
