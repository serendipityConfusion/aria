import type {
  CodexEntry,
  ConversationModelChange,
  HandoffProposal,
  HandoffPreview,
  HandoffStart,
  HandoffStatus,
  ModelChoice,
  WorkspaceRequest,
} from '@aria/contracts'
import type { Database } from '@aria/assistant-core/platform/db'
import { fingerprint } from '@aria/assistant-core/platform/hash'
import { randomUUID } from 'node:crypto'
import { assemble } from './preview.js'
import { HandoffStore, type RecordData } from './store.js'
import type { Recipient } from './recipient.js'

type Source = { entries: CodexEntry[]; running: boolean; stamp: string; truncated: boolean }
type Ports = {
  source(assistant: string, id: string, queued?: boolean): Promise<Source>
  resolve(assistant: string, to: ModelChoice): Promise<Recipient>
  create(assistant: string, id: string, change: ConversationModelChange): Promise<unknown>
  inspect(assistant: string, id: string): Promise<{ id: string | null; modelRouteId: string } | null>
}
const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)
const fields = (v: unknown, names: string[]) =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => names.includes(k))
const invalid = (): never => {
  throw Error('INVALID_MESSAGE')
}
function proposal(value: unknown, start: boolean) {
  const v = value as HandoffStart
  if (
    !fields(v, ['from', 'to', 'strategy', 'omit', ...(start ? ['confirm', 'actionId', 'revision'] : [])]) ||
    !fields(v.from, ['engine', 'conversationId']) ||
    v.from.engine !== 'codex' ||
    !uuid(v.from.conversationId) ||
    !fields(v.to, ['providerId', 'model', 'binding', 'effort']) ||
    typeof v.to.providerId !== 'string' ||
    typeof v.to.model !== 'string' ||
    !Object.values(v.to).every((s) => typeof s === 'string' && s.length <= 512) ||
    v.strategy !== 'summary' ||
    (v.omit !== undefined &&
      (!Array.isArray(v.omit) || v.omit.length > 3 || !v.omit.every((s) => typeof s === 'string'))) ||
    (start && (v.confirm !== true || !uuid(v.actionId) || !uuid(v.revision)))
  )
    invalid()
  return v
}

export class Coordinator {
  readonly store: HandoffStore
  private previews = new Map<string, string>()
  private locks = new Map<string, Promise<unknown>>()
  constructor(
    db: Database,
    key: Buffer,
    readonly ports: Ports,
  ) {
    this.store = new HandoffStore(db, key)
  }
  async init() {
    await this.store.init()
  }
  beforeSwitch() {
    if (this.locks.size) throw Error('HANDOFF_LOCKED')
    this.previews.clear()
  }
  // Serialise only commands on the same source. No DB transaction spans a
  // session refresh, target creation or wait for a native response.
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(key)
    const run = (prior ?? Promise.resolve()).catch(() => {}).then(work)
    this.locks.set(key, run)
    try {
      return await run
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key)
    }
  }
  async request(input: WorkspaceRequest) {
    const { assistant, url, method, body } = input
    if (
      !fields(input, ['assistant', 'url', 'method', 'body', 'modelRouteId', 'fileVersion', 'workspaceId']) ||
      input.modelRouteId !== undefined ||
      input.fileVersion !== undefined
    )
      invalid()
    if (method === 'POST' && url === 'handoff/preview') return this.preview(assistant, proposal(body, false))
    if (method === 'POST' && url === 'handoff/start') return this.start(assistant, proposal(body, true))
    const id = (body as { handoffId?: unknown })?.handoffId
    if (method === 'POST' && url === 'handoff/cancel' && fields(body, ['handoffId']) && uuid(id))
      return this.cancel(assistant, id)
    if (method === 'GET' && body == null && url.startsWith('handoff/status?id=')) {
      const key = url.slice('handoff/status?id='.length)
      if (uuid(key)) return this.status(assistant, key)
    }
    return invalid()
  }
  private async material(assistant: string, p: HandoffProposal, queued = false) {
    const source = await this.ports.source(assistant, p.from.conversationId, queued)
    const dest = await this.ports.resolve(assistant, p.to)
    const summary = assemble(source.entries, dest.limit, p.omit, source.truncated)
    const stamp = fingerprint([assistant, p.from, p.to, p.strategy, p.omit, source.stamp, dest, summary])
    return { source, dest, summary, stamp }
  }
  async preview(assistant: string, p: HandoffProposal): Promise<HandoffPreview> {
    return this.serial(p.from.conversationId, async () => {
      if (
        (await this.store.source(assistant, p.from.conversationId)).some(
          ({ status: s }) => !s.targetRemoved && ['departing', 'pending', 'departed'].includes(s.status),
        )
      )
        throw Error('HANDOFF_LOCKED')
      const { source, dest, summary, stamp } = await this.material(assistant, p)
      const revision = randomUUID()
      if (this.previews.size >= 64) this.previews.delete(this.previews.keys().next().value!)
      this.previews.set(revision, stamp)
      return { ...summary, revision, recipient: dest.recipient, model: dest.model, running: source.running }
    })
  }
  async start(assistant: string, input: HandoffStart) {
    return this.serial(input.from.conversationId, async () => {
      const prior = await this.store.find(assistant, 'action_id', input.actionId)
      if (prior) {
        if (fingerprint(prior.input) !== fingerprint(input)) throw Error('ID_REUSED')
        return prior.status
      }
      const expected = this.previews.get(input.revision)
      if (!expected) throw Error('STALE_REVISION')
      const { source, dest, summary, stamp } = await this.material(assistant, input).catch(() => {
        throw Error('STALE_REVISION')
      })
      if (stamp !== expected) throw Error('STALE_REVISION')
      const now = Date.now()
      const r: RecordData = {
        assistant,
        input,
        target: randomUUID(),
        version: 0,
        stamp,
        recipient: dest.stamp,
        model: dest.model,
        pin: dest.change.id!,
        text: summary.text,
        status: {
          handoffId: randomUUID(),
          strategy: 'summary',
          status: source.running ? 'pending' : 'departing',
          from: input.from,
          contextChars: summary.contextChars,
          truncated: summary.truncated,
          createdAt: now,
          updatedAt: now,
        },
      }
      await this.store.save(r)
      this.previews.delete(input.revision)
      if (!source.running) await this.create(r, dest)
      return r.status
    })
  }
  private async create(r: RecordData, dest: Recipient) {
    // The caller may lose the response after commit. Only the reserved ID
    // and concrete model binding can establish the outcome.
    try {
      await this.ports.create(r.assistant, r.target, dest.change)
    } catch {
      /* reconcile below */
    }
    await this.reconcile(r)
  }
  private async reconcile(r: RecordData) {
    const actual = await this.ports.inspect(r.assistant, r.target).catch(() => undefined)
    if (actual === null) return this.finish(r, 'failed', 'HANDOFF_CREATE')
    if (actual === undefined || actual.id !== r.pin) {
      if (r.status.code !== 'RESULT_UNKNOWN') await this.finish(r, 'departing', 'RESULT_UNKNOWN')
      return
    }
    r.route = actual.modelRouteId
    r.status.to = { engine: 'direct', conversationId: r.target }
    r.status.awaitingMessage = true
    await this.finish(r, 'departed')
  }
  private async finish(r: RecordData, status: HandoffStatus['status'], code?: string) {
    r.status.status = status
    r.status.updatedAt = Date.now()
    if (code) r.status.code = code
    else delete r.status.code
    if (status === 'cancelled' || status === 'failed') r.text = ''
    await this.store.save(r)
  }
  async links(assistant: string, engine: 'codex' | 'direct', id?: string) {
    const records = !id
      ? await this.store.all(assistant)
      : engine === 'codex'
        ? await this.store.source(assistant, id)
        : [await this.store.find(assistant, 'target_key', 'direct:' + id)]
    const statuses = new Map<string, HandoffStatus[]>()
    for (const r of records) {
      if (!r) continue
      const s = r.status
      const key = engine === 'codex' ? s.from?.conversationId : s.to?.conversationId
      if (key) statuses.set(key, [...(statuses.get(key) ?? []), s])
    }
    return (key: string) => (statuses.has(key) ? { handoffs: statuses.get(key)! } : {})
  }
  async removeSource(assistant: string, id: string) {
    for (const row of await this.store.source(assistant, id)) {
      delete row.status.from
      row.text = ''
      delete row.status.awaitingMessage
      await this.store.save(row)
    }
  }
  private async get(assistant: string, id: string) {
    const r = await this.store.find(assistant, 'id', id)
    if (!r) throw Error('NOT_FOUND')
    return r
  }
  async status(assistant: string, id: string) {
    return (await this.get(assistant, id)).status
  }
  async cancel(assistant: string, id: string) {
    const current = await this.get(assistant, id)
    return this.serial(current.input.from.conversationId, async () => {
      const r = await this.get(assistant, id)
      if (r.status.status === 'pending') await this.finish(r, 'cancelled')
      return r.status
    })
  }
  async recover() {
    for (const row of await this.store.unfinished()) {
      await this.serial(row.input.from.conversationId, async () => {
        const r = await this.get(row.assistant, row.status.handoffId)
        if (r.status.status === 'departing') return this.reconcile(r)
        if (r.status.status !== 'pending') return
        const current = await this.material(r.assistant, r.input, true).catch(() => null)
        if (!current || current.stamp !== r.stamp) return this.finish(r, 'failed', 'STALE_REVISION')
        if (!current.source.running) {
          await this.finish(r, 'departing')
          await this.create(r, current.dest)
        }
      })
    }
  }
  async sourceCommand<T>(assistant: string, id: string, url: string, run: () => Promise<T>) {
    if (
      !uuid(id) ||
      [
        'agent/cancelLogin',
        'agent/cancelOAuth',
        'agent/poll',
        'agent/models',
        'agent/defaults',
        'agent/resources',
        'agent/native',
        'agent/servers',
      ].includes(url)
    )
      return run()
    return this.serial(id, async () => {
      const rows = await this.store.source(assistant, id)
      for (const { status: s } of rows) {
        if (
          s.status === 'departing' ||
          (s.status === 'departed' && url !== 'agent/remove') ||
          (s.status === 'pending' &&
            !['agent/stop', 'agent/decide', 'agent/permission', 'agent/calendar'].includes(url))
        )
          throw Error('HANDOFF_LOCKED')
      }
      return run()
    })
  }
}
