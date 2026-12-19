import type { Scope } from '@aria/assistant-core/platform/scope'

// 身份由可信平台接入层验签后提供，不能从消息正文提取。
export type BotPeer = Readonly<{ platform: string; user: string; chat: string }>
export type BotBinding = (peer: BotPeer) => Promise<Scope | null>
export type BotMessage = Readonly<{ messageId: string; text: string }>
export type BotUpdate = Readonly<{ seq: number; kind: 'message' | 'web' | 'wait' | 'error'; text: string }>
export interface BotChannel {
  receive(peer: BotPeer, message: BotMessage): Promise<void>
  updates(peer: BotPeer, after: number, signal: AbortSignal): AsyncGenerator<BotUpdate, void>
}
