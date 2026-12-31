import type { HandoffDirectory } from '@aria/assistant-core'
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
import { assemble, fitsSummary } from './preview.js'
import { currentChoice, HandoffStore, type RecordData } from './store.js'
import { codexProfile, type CodexRecipient } from './codex.js'
import type { CodexHost } from '../codex/host.js'
import type { Recipient } from './recipient.js'

type Source = {
  directory?: HandoffDirectory
  readOnly?: boolean
  title?: string
  archived?: boolean
  entries: CodexEntry[]
  running: boolean
  stamp: string
  truncated: boolean
  stepLimit?: boolean
  directId?: string | null
  profile?: string
  gateway?: string
}
type Ports = {
  fileTools(assistant: string): Promise<NonNullable<HandoffPreview['scope']>['tools']>
  directSource?(assistant: string, id: string, queued?: boolean): Promise<Source & { directId: string | null }>
  codex?: Pick<
    CodexHost,
    'handoffScope' | 'resolveHandoff' | 'createHandoff' | 'inspectHandoff' | 'retargetHandoff' | 'replaceGatewayHandoff'
  >
  source(assistant: string, id: string, queued?: boolean): Promise<Source>
  resolve(assistant: string, to: ModelChoice, sourceId?: string | null): Promise<Recipient>
  create(
    assistant: string,
    id: string,
    change: ConversationModelChange,
    history?: Pick<Source, 'title' | 'archived'>,
    commit?: (route: string) => Promise<void>,
    directory?: HandoffDirectory,
  ): Promise<unknown>
  reselect?(
    assistant: string,
    id: string,
    change: ConversationModelChange,
    commit: (route: string) => Promise<void>,
  ): Promise<unknown>
  inspect(
    assistant: string,
    id: string,
  ): Promise<{
    id: string | null
    modelRouteId: string
    directoryVersion?: number
    files?: HandoffDirectory['files']
  } | null>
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
    !fields(v, [
      'from',
      'to',
      'strategy',
      'omit',
      'retarget',
      'inline',
      ...(start ? ['confirm', 'actionId', 'revision'] : []),
    ]) ||
    !fields(v.from, ['engine', 'conversationId']) ||
    (v.from.engine !== 'codex' && v.from.engine !== 'direct') ||
    !uuid(v.from.conversationId) ||
    !fields(v.to, ['providerId', 'model', 'binding', 'effort']) ||
    typeof v.to.providerId !== 'string' ||
    typeof v.to.model !== 'string' ||
    !Object.values(v.to).every((s) => typeof s === 'string' && s.length <= 512) ||
    v.strategy !== 'summary' ||
    (v.inline !== undefined && (v.inline !== true || v.retarget !== undefined)) ||
    (v.retarget !== undefined && (!uuid(v.retarget) || v.omit !== undefined)) ||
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
    if (this.ports.codex) {
      for (const r of await this.store.codexTargets()) {
        if (r.status.delivery === 'bound')
          await this.ports.codex.inspectHandoff(r.assistant, r.target, r.status.handoffId, true)
      }
    }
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
  private async readSource(assistant: string, p: HandoffProposal, queued = false) {
    const { engine, conversationId } = p.from
    const profile = codexProfile(p.to)
    if (profile && !this.ports.codex) throw Error('HANDOFF_CAPABILITY')
    if (engine === 'direct' && !this.ports.directSource) throw Error('HANDOFF_RECIPIENT')
    const incoming = await this.store.find(assistant, 'target_key', engine + ':' + conversationId)
    if (
      incoming?.status.awaitingMessage ||
      incoming?.status.delivery === 'unknown' ||
      incoming?.status.delivery === 'bound' ||
      incoming?.status.status === 'departing'
    )
      throw Error('HANDOFF_BLOCKED')
    const source: Source =
      engine === 'direct'
        ? await this.ports.directSource!(assistant, conversationId, queued)
        : await this.ports.source(assistant, conversationId, queued)
    if (profile && profile === source.profile && !source.gateway) throw Error('HANDOFF_RECIPIENT')
    return incoming ? { ...source, entries: source.entries.filter((e) => e.kind === 'user') } : source
  }
  private async material(assistant: string, p: HandoffProposal, checked?: Source) {
    const source = checked ?? (await this.readSource(assistant, p))
    const readOnly = p.from.engine === 'direct' || source.readOnly
    const profile = codexProfile(p.to)
    const dest =
      profile && this.ports.codex
        ? await this.ports.codex.resolveHandoff(profile, p.to, readOnly)
        : await this.ports.resolve(assistant, p.to, source.directId)
    const summary = assemble(
      source.entries,
      dest.limit,
      p.omit,
      source.truncated,
      p.from.engine === 'codex' ? 'Codex' : 'Aria',
    )
    const files = source.directory?.files
    const tools = files?.state === 'selected' ? await this.ports.fileTools(assistant) : []
    const stamp = fingerprint([
      ...tools,
      assistant,
      p.from,
      p.to,
      p.strategy,
      p.omit,
      source.stamp,
      dest,
      summary,
      ...(p.inline ? [true] : []),
    ])
    return { source, dest, summary, stamp, files, tools }
  }
  // A pending first message has no history of its own. Only reuse the exact
  // summary the user kept, even if the original conversation is still available.
  private async replacement(assistant: string, p: HandoffProposal, row?: RecordData) {
    const { engine, conversationId } = p.from
    const r = row ?? (await this.get(assistant, p.retarget!))
    if (
      r.target !== conversationId ||
      r.status.to?.engine !== engine ||
      r.status.status !== 'departed' ||
      !r.status.awaitingMessage ||
      !r.text ||
      r.first ||
      r.dispatch ||
      r.status.delivery !== (engine === 'codex' ? 'ready' : undefined)
    )
      throw Error('HANDOFF_LOCKED')
    const profile = codexProfile(p.to)
    const replacingGateway = engine === 'codex' && !profile && currentChoice(r).providerId.startsWith('gateway:')
    if (!replacingGateway && !!profile !== (engine === 'codex')) throw Error('HANDOFF_RECIPIENT')
    if ((profile || replacingGateway) && !this.ports.codex) throw Error('HANDOFF_CAPABILITY')
    const scope =
      engine === 'codex'
        ? await this.ports.codex!.handoffScope(assistant, conversationId, r.status.handoffId, r.pin)
        : undefined
    let files = scope?.files
    const dest =
      profile && this.ports.codex
        ? await this.ports.codex.resolveHandoff(profile, p.to, scope?.readOnly)
        : await this.ports.resolve(assistant, p.to)
    if (!fitsSummary(r.text, dest.limit)) throw Error('HANDOFF_BUDGET')
    let route = r.route
    let directoryVersion: number | undefined
    if ('change' in dest && !replacingGateway) {
      const actual = await this.ports.inspect(assistant, conversationId)
      if (!actual || actual.id !== r.pin) throw Error('STALE_REVISION')
      files = actual.files
      directoryVersion = actual.directoryVersion
      route = actual.modelRouteId
    }
    const tools = files?.state === 'selected' ? await this.ports.fileTools(assistant) : []
    const stamp = fingerprint([
      ...tools,
      assistant,
      p.from,
      p.retarget,
      p.to,
      r.version,
      r.text,
      route,
      dest,
      directoryVersion,
      files,
    ])
    const { contextChars, truncated } = r.status
    return {
      dest,
      stamp,
      route,
      files,
      tools,
      source: { running: false, stepLimit: false },
      summary: { text: r.text, contextChars, truncated, sections: [] },
    }
  }
  private async retarget(assistant: string, input: HandoffStart) {
    const r = await this.get(assistant, input.retarget!)
    if (r.retarget?.actionId === input.actionId) {
      if (fingerprint(r.retarget) !== fingerprint(input)) throw Error('ID_REUSED')
      return r.status
    }
    const expected = this.previews.get(input.revision)
    if (!expected) throw Error('STALE_REVISION')
    const { dest, stamp, route } = await this.replacement(assistant, input, r)
    if (stamp !== expected) throw Error('STALE_REVISION')
    const commit = async (next: string) => {
      r.retarget = input
      r.route = next
      r.recipient = dest.stamp
      r.model = dest.model
      r.pin = 'settings' in dest ? dest.stamp : dest.change.id!
      if ('effort' in dest && dest.effort) r.status.effort = dest.effort
      else delete r.status.effort
      r.status.updatedAt = Math.max(Date.now(), r.status.updatedAt + 1)
      await this.store.save(r)
    }
    if ('settings' in dest) {
      await this.ports.codex!.retargetHandoff(assistant, r.target, r.status.handoffId, r.pin, dest, commit)
    } else if (input.from.engine === 'codex') {
      // Only an empty, never-dispatched retired target can change engines.
      // Re-key its handoff, remove the placeholder and create the direct route atomically.
      const target = randomUUID()
      await this.ports.codex!.replaceGatewayHandoff(
        assistant,
        r.target,
        r.status.handoffId,
        r.pin,
        async (state, remove) => {
          const history = { title: state.title, archived: !!state.archived }
          await this.ports.create(assistant, target, dest.change, history, async (next) => {
            await remove()
            r.target = target
            r.targetEngine = 'direct'
            r.status.to = { engine: 'direct', conversationId: target }
            delete r.status.delivery
            await commit(next)
          })
        },
      )
    } else {
      if (!this.ports.reselect || !route) throw Error('HANDOFF_CAPABILITY')
      await this.ports.reselect(assistant, r.target, { ...dest.change, modelRouteId: route }, commit)
    }
    this.previews.delete(input.revision)
    return r.status
  }
  async preview(assistant: string, p: HandoffProposal): Promise<HandoffPreview> {
    return this.serial(p.from.conversationId, async () => {
      if (
        (await this.store.source(assistant, p.from.conversationId, p.from.engine)).some(
          ({ status: s }) => !s.targetRemoved && ['departing', 'pending', 'departed'].includes(s.status),
        )
      )
        throw Error('HANDOFF_LOCKED')
      const { source, dest, summary, stamp, files, tools } = p.retarget
        ? await this.replacement(assistant, p)
        : await this.material(assistant, p)
      const revision = randomUUID()
      if (this.previews.size >= 64) this.previews.delete(this.previews.keys().next().value!)
      this.previews.set(revision, stamp)
      return {
        ...summary,
        scope: {
          tools,
          state: files?.state ?? 'unset',
          directories:
            files?.state === 'selected' ? (files.directories ?? []).map(({ alias, path }) => ({ alias, path })) : [],
          target:
            'settings' in dest
              ? dest.settings.permissions === 'read-only'
                ? 'codex-read-only'
                : 'codex-workspace'
              : 'direct',
        },
        revision,
        recipient: dest.recipient,
        model: dest.model,
        running: source.running,
        ...(source.stepLimit && { stepLimit: true }),
      }
    })
  }
  async start(assistant: string, input: HandoffStart) {
    return this.serial(input.from.conversationId, async () => {
      const prior = await this.store.find(assistant, 'action_id', input.actionId)
      if (prior) {
        if (fingerprint(prior.input) !== fingerprint(input)) throw Error('ID_REUSED')
        return prior.status
      }
      if (input.retarget) return this.retarget(assistant, input)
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
        pin: 'settings' in dest ? dest.stamp : dest.change.id!,
        targetEngine: 'settings' in dest ? 'codex' : 'direct',
        text: summary.text,
        status: {
          handoffId: randomUUID(),
          ...(input.inline && { inline: true }),
          strategy: 'summary',
          status: source.running ? 'pending' : 'departing',
          from: input.from,
          ...('effort' in dest && dest.effort && { effort: dest.effort }),
          contextChars: summary.contextChars,
          truncated: summary.truncated,
          createdAt: now,
          updatedAt: now,
        },
      }
      await this.store.save(r)
      this.previews.delete(input.revision)
      if (!source.running) await this.create(r, dest, source)
      return r.status
    })
  }
  private async create(r: RecordData, dest: Recipient | CodexRecipient, source: Source) {
    // Only copy local display metadata. Do not include it in the model context.
    const history = r.status.inline ? { title: source.title || '当前对话', archived: !!source.archived } : undefined
    // The caller may lose the response after commit. Only the reserved ID
    // and concrete model binding can establish the outcome.
    try {
      if ('settings' in dest)
        await this.ports.codex!.createHandoff(
          r.assistant,
          r.target,
          r.status.handoffId,
          dest,
          r.status.contextChars,
          history,
          source.directory,
        )
      else await this.ports.create(r.assistant, r.target, dest.change, history, undefined, source.directory)
    } catch {
      /* reconcile below */
    }
    await this.reconcile(r)
  }
  private async reconcile(r: RecordData) {
    const engine = r.targetEngine ?? 'direct'
    const actual = await (
      engine === 'codex'
        ? this.ports.codex!.inspectHandoff(r.assistant, r.target, r.status.handoffId)
        : this.ports.inspect(r.assistant, r.target)
    ).catch(() => undefined)
    if (actual === null) return this.finish(r, 'failed', 'HANDOFF_CREATE')
    if (actual === undefined || actual.id !== r.pin) {
      if (r.status.code !== 'RESULT_UNKNOWN') await this.finish(r, 'departing', 'RESULT_UNKNOWN')
      return
    }
    r.route = actual.modelRouteId
    r.status.to = { engine, conversationId: r.target }
    if (engine === 'codex') r.status.delivery = 'ready'
    r.status.awaitingMessage = true
    await this.finish(r, 'departed')
  }
  private async finish(r: RecordData, status: HandoffStatus['status'], code?: string) {
    r.status.status = status
    r.status.updatedAt = Date.now()
    if (code) r.status.code = code
    else delete r.status.code
    if (status === 'cancelled' || status === 'failed') {
      r.text = ''
      delete r.status.effort
    }
    await this.store.save(r)
  }
  async links(assistant: string, engine: 'codex' | 'direct', id?: string) {
    const records = !id
      ? await this.store.all(assistant)
      : [
          ...(await this.store.source(assistant, id, engine)),
          await this.store.find(assistant, 'target_key', engine + ':' + id),
        ]
    const statuses = new Map<string, HandoffStatus[]>()
    for (const r of records) {
      if (!r) continue
      const s = r.status
      for (const end of [s.from, s.to]) {
        if (end?.engine !== engine) continue
        const key = end.conversationId
        statuses.set(key, [...(statuses.get(key) ?? []), s])
      }
    }
    return (key: string) => (statuses.has(key) ? { handoffs: statuses.get(key)! } : {})
  }
  async remove(assistant: string, id: string, engine: 'codex' | 'direct') {
    const target = await this.store.find(assistant, 'target_key', engine + ':' + id)
    if (target) {
      if (target.status.status === 'departing') throw Error('HANDOFF_LOCKED')
      target.text = ''
      delete target.status.to
      delete target.status.awaitingMessage
      delete target.status.effort
      delete target.status.delivery
      target.status.targetRemoved = true
      target.status.updatedAt = Math.max(Date.now(), target.status.updatedAt + 1)
      await this.store.save(target)
    }
    for (const row of await this.store.source(assistant, id, engine)) {
      if (row.status.status === 'departing' || row.status.status === 'pending' || row.status.delivery === 'bound')
        throw Error('HANDOFF_LOCKED')
      delete row.status.from
      row.text = ''
      delete row.status.awaitingMessage
      delete row.status.effort
      if (row.status.delivery === 'ready') delete row.status.delivery
      row.status.updatedAt = Math.max(Date.now(), row.status.updatedAt + 1)
      await this.store.save(row)
    }
  }
  async directCommand<T>(assistant: string, id: string, method: string, run: () => Promise<T>, stop = false) {
    return this.serial(id, async () => {
      const rows = await this.store.source(assistant, id, 'direct')
      if (
        rows.some(
          ({ status: s }) =>
            (s.status === 'pending' && !stop) ||
            s.status === 'departing' ||
            (s.status === 'departed' && method !== 'DELETE'),
        )
      )
        throw Error('HANDOFF_LOCKED')
      return run()
    })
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
        // While waiting, check for blocked work without spawning a Codex process on every poll.
        const source = await this.readSource(r.assistant, r.input, true).catch(() => null)
        if (source?.running) return
        const current = source && (await this.material(r.assistant, r.input, source).catch(() => null))
        if (!current || current.stamp !== r.stamp) return this.finish(r, 'failed', 'STALE_REVISION')
        await this.finish(r, 'departing')
        await this.create(r, current.dest, current.source)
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
        'agent/transcript',
        'agent/models',
        'agent/defaults',
        'agent/resources',
        'agent/native',
        'agent/servers',
      ].includes(url)
    )
      return run()
    return this.serial(id, async () => {
      const target = await this.store.find(assistant, 'target_key', 'codex:' + id)
      const s = target?.status
      if (
        s?.status === 'departing' ||
        (s?.delivery === 'bound' &&
          !['agent/stop', 'agent/send', 'agent/permission', 'agent/decide', 'agent/calendar'].includes(url)) ||
        (s?.delivery === 'unknown' && url !== 'agent/remove') ||
        (s?.awaitingMessage && !['agent/send', 'agent/remove', 'agent/history', 'agent/stop'].includes(url))
      )
        throw Error('HANDOFF_LOCKED')
      const rows = await this.store.source(assistant, id)
      for (const { status: s } of rows) {
        if (
          s.status === 'departing' ||
          (s.status === 'departed' && (url !== 'agent/remove' || s.delivery === 'bound')) ||
          (s.status === 'pending' &&
            !['agent/stop', 'agent/decide', 'agent/permission', 'agent/calendar'].includes(url))
        )
          throw Error('HANDOFF_LOCKED')
      }
      return run()
    })
  }
}
