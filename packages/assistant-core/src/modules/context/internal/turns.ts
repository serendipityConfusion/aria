import type { HistoryMessage } from '../../conversations/contract/index.js'

/** 一轮从一条用户消息开始，包含其后的助手回复，直到下一条用户消息。 */
export type Turn = Readonly<{ startSeq: number; endSeq: number; messages: readonly HistoryMessage[] }>

export function groupTurns(messages: readonly HistoryMessage[]): Turn[] {
  const turns: { messages: HistoryMessage[] }[] = []
  for (const m of messages) {
    const last = turns.at(-1)
    if (m.role === 'user' || !last) turns.push({ messages: [m] })
    else last.messages.push(m)
  }
  return turns.map(t => ({ startSeq: t.messages[0]!.seq, endSeq: t.messages.at(-1)!.seq, messages: t.messages }))
}

/**
 * 可压缩的轮次：保留最近 keepRecentTurns 轮，当前输入所在的最后一轮无论如何都保留。
 * 开头若是没有用户消息的残缺轮次（只有助手回复），也只能整体压缩。
 */
export function splitForCompaction(turns: readonly Turn[], keepRecentTurns: number): { older: Turn[]; recent: Turn[] } {
  const keep = Math.max(1, keepRecentTurns)
  const cut = Math.max(0, turns.length - keep)
  return { older: turns.slice(0, cut), recent: turns.slice(cut) }
}
