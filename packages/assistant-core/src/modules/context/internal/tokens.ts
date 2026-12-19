import type { ChatMessage } from '../contract/index.js'

export interface TokenCounter {
  count(text: string): number
}

/**
 * 没有目标模型分词器时的保守估算：中日韩字符按 1.2、其他字符按 0.3 计，再留 10% 余量。
 * 宁可多算，避免实际请求超出窗口。
 */
export const conservativeCounter: TokenCounter = {
  count(text) {
    let n = 0
    for (const ch of text) n += ch.codePointAt(0)! >= 0x2e80 ? 1.2 : 0.3
    return Math.ceil(n * 1.1)
  },
}

/** 每条消息的结构开销（角色标记等）。 */
export const MESSAGE_OVERHEAD = 4

export function countMessages(counter: TokenCounter, messages: readonly ChatMessage[]): number {
  return messages.reduce(
    (sum, m) => sum + MESSAGE_OVERHEAD + counter.count(m.role === 'tool' ? JSON.stringify(m) : m.content),
    0,
  )
}
