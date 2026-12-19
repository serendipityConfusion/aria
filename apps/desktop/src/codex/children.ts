import { randomUUID } from 'node:crypto'
import type { Frame } from './rpc.js'

type Child = { label: string; turn: string; prefix: string }
type Params = Frame['params']

// Each app-server is private to one conversation. Both generations of Codex
// announce spawns on the parent stream and echo the root turn on child starts.
export class ChildTurns {
  private known = new Map<string, Child>()
  get running() {
    return [...this.known].filter(([, child]) => child.turn)
  }
  clear() {
    this.known.clear()
  }
  observe(parentId: string, item: Params) {
    const ids =
      item.type === 'collabAgentToolCall' &&
      ['spawnAgent', 'resumeAgent', 'sendInput', 'followupTask'].includes(item.tool) &&
      item.senderThreadId === parentId
        ? item.receiverThreadIds
        : item.type === 'subAgentActivity' && (item.kind === 'started' || item.kind === 'interacted')
          ? [item.agentThreadId]
          : []
    for (const id of ids ?? []) {
      if (typeof id !== 'string' || !id || id === parentId || this.known.has(id)) continue
      const name = typeof item.agentPath === 'string' ? item.agentPath.slice(0, 80) : ''
      this.known.set(id, { label: '子代理 ' + (name || this.known.size + 1), prefix: randomUUID(), turn: '' })
    }
  }
  start(p: Params, root: string) {
    const child = this.known.get(p.threadId)
    if (!child || !root || p.turn?.rootTurnId !== root || !p.turn?.id || child.turn) return
    child.turn = p.turn.id
    return child
  }
  current(p: Params) {
    const child = this.known.get(p.threadId)
    if (child?.turn && child.turn === (p.turnId ?? p.turn?.id)) return child
    return undefined
  }
}
