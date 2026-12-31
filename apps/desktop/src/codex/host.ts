import type { HandoffDirectory } from '@aria/assistant-core'
import { currentChoice } from '../handoff/store.js'
import { type CodexDelivery, resolveCodex, type CodexRecipient } from '../handoff/codex.js'
import { historyChange } from '@aria/contracts/history'
import { probeCodex, type compatibility } from './protocol.js'
import type { CodexTurnExtension } from './turn-extension.js'
import type { Runtime } from '@aria/assistant-core'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, realpath, lstat, rmdir } from 'node:fs/promises'
import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import type {
  ModelChoice,
  CodexModels,
  CodexModelDisplay,
  CodexProfile,
  CodexSummary,
  WorkspaceRequest,
} from '@aria/contracts'
import { McpAuthorization } from './oauth.js'
import { AccountChange } from './account.js'
import { effectiveSettings, modelChoices, modelDisplay, type TextSkills } from './resources.js'
import { CodexRpc, type NativeCodex } from './rpc.js'
import { active, identity, Session, summary, type Saved } from './session.js'

const uuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)
type Row = { id: string; metadata: Record<string, unknown>; payload: Record<string, unknown> }
const recipient = (s: Saved) => (s.profile ?? 'local') + ':' + (s.settings?.gateway?.id ?? 'native')
// An unlinked scratch conversation is private to the composer until its first send.
const draft = (s: Saved) =>
  s.scratch &&
  !s.recoveredDraft &&
  !s.settings?.gateway &&
  !s.handoffId &&
  !s.threadId &&
  !s.lastMessageId &&
  s.status === 'idle'
type Grant = { grant: string; path: string; identity: string; expires: number }

export class CodexHost {
  private previews = new Map<string, { client: CodexRpc; result: Promise<CodexModelDisplay | CodexModels> }>()
  private grants = new Map<string, Grant>()
  private sessions = new Map<string, Session>()
  private closed = false
  private pending = new Set<Session>()
  private changing = new Set<CodexProfile>()
  private oauth = new Map<CodexProfile, McpAuthorization>()
  private account?: AccountChange | undefined
  constructor(
    private db: Database,
    private key: Buffer,
    private native: NativeCodex | null,
    private check: () => void,
    private directory: string,
    private textSkills: (assistant: string) => ReturnType<TextSkills>,
    private tools: Runtime['codexTools'],
    private usage: import('../usage.js').Usage,
    private onRemove?: (assistant: string, id: string) => Promise<void>,
    private onSave?: () => void,
    private delivery?: CodexDelivery,
  ) {}
  private deviceFactory(assistant: string, state: Saved) {
    return () => this.tools(assistant, state.id, recipient(state))
  }
  private cli?: ReturnType<typeof compatibility>
  async init() {
    if (this.native) this.cli = await probeCodex(this.native)
    await this.db
      .sql()
      .query(
        'CREATE TABLE IF NOT EXISTS desktop_codex (id text PRIMARY KEY, assistant text NOT NULL, metadata jsonb NOT NULL, payload jsonb NOT NULL)',
      )
  }
  private async save(assistant: string, s: Saved, createOnly = false, commit?: () => Promise<void>) {
    if (draft(s)) return
    const scope = assistant + ':' + s.id
    await this.db.transaction(async () => {
      const result = await this.db
        .sql()
        .query(
          'INSERT INTO desktop_codex VALUES($1,$2,$3,$4)' +
            (createOnly
              ? ''
              : ' ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,payload=excluded.payload WHERE desktop_codex.assistant=excluded.assistant'),
          [
            s.id,
            assistant,
            JSON.stringify(protect(this.key, scope + ':meta', JSON.stringify(summary(s)))),
            JSON.stringify(protect(this.key, scope, JSON.stringify(s))),
          ],
        )
      if (result.affectedRows !== 1) throw Error('STALE_REVISION')
      await this.delivery?.observe(assistant, s)
      await commit?.()
    })
    this.onSave?.()
  }
  private async list(assistant: string) {
    const { rows } = await this.db
      .sql()
      .query<Row>('SELECT id,metadata FROM desktop_codex WHERE assistant=$1', [assistant])
    const items = rows.map((row) => {
      const key = assistant + ':' + row.id
      const live = this.sessions.get(key)
      if (live) return summary(live.state)
      const item: CodexSummary = JSON.parse(unprotect(this.key, key + ':meta', row.metadata))
      if (active(item.status)) {
        item.status = 'interrupted'
        item.waiting = false
      }
      return item
    })
    // The first turn can still be starting while its thread mapping is being saved.
    const listed = new Set(items.map((item) => item.id))
    for (const [key, session] of this.sessions) {
      if (key.startsWith(assistant + ':') && !listed.has(session.state.id) && !draft(session.state))
        items.push(summary(session.state))
    }
    return items.sort((a, b) => b.updated - a.updated)
  }
  private async takeGrant(assistant: string, body: Record<string, unknown>) {
    const g = this.grants.get(assistant)
    if (!g || body.confirm !== true || body.grant !== g.grant || g.expires < Date.now()) throw Error('CODEX_PROJECT')
    this.grants.delete(assistant)
    if ((await identity(g.path)) !== g.identity) throw Error('ROOT_CHANGED')
    this.check()
    return g
  }
  private async workspaceRoot() {
    const parent = join(await realpath(this.directory), 'workspaces')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    if ((await realpath(parent)) !== parent) throw Error('ROOT_CHANGED')
    return parent
  }
  private async scratch(id: string) {
    const path = join(await this.workspaceRoot(), id)
    await mkdir(path, { mode: 0o700 })
    return { path, identity: await identity(path) }
  }
  // A scratch workspace can contain user work. Never recursively remove it.
  private async release(state: Saved) {
    if (!state.scratch || state.path !== join(await realpath(this.directory), 'workspaces', state.id)) return
    if ((await identity(state.path).catch(() => null)) === state.identity) await rmdir(state.path).catch(() => {})
  }
  private async profile(profile: Saved['profile']) {
    if (!this.native || profile !== 'aria') return this.native
    const codexHome = join(await realpath(this.directory), 'codex-agent')
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    const dir = await lstat(codexHome)
    if (
      !dir.isDirectory() ||
      dir.mode & 0o077 ||
      codexHome === (await realpath(this.native.codexHome).catch(() => this.native!.codexHome))
    )
      throw Error('CODEX_ACCOUNT')
    return { ...this.native, codexHome }
  }
  // A preview must not reserve the session or delay a send. Share only concurrent
  // reads, never a stale result from another project or CODEX_HOME.
  private async preview(profile: CodexProfile, list: boolean, state?: Saved) {
    const native = await this.profile(profile)
    if (!native) throw Error('CODEX_MISSING')
    const cwd = state?.path ?? (await this.workspaceRoot())
    if (state && (await identity(cwd)) !== state.identity) throw Error('ROOT_CHANGED')
    this.check()
    if (this.closed) throw Error('CODEX_OFFLINE')
    if (this.changing.has(profile) || (profile === 'aria' && this.account)) throw Error('CODEX_BUSY')
    const settings = state?.settings ?? { model: '', effort: '', disabled: [] }
    const key = JSON.stringify([list, profile, cwd, settings.model, settings.effort])
    const current = this.previews.get(key)
    if (current) return current.result
    if (this.previews.size >= 4) throw Error('CODEX_BUSY')
    const client: CodexRpc = new CodexRpc(
      native,
      cwd,
      ({ id }) => {
        if (id !== undefined) client.unsupported(id)
      },
      () => {},
      'plan',
    )
    const timeout = setTimeout(() => void client.close(), 5000)
    const result = client
      .initialize()
      .then(async () => {
        if (list) return modelChoices(client, native, cwd)
        const { model, effort } = await effectiveSettings(client, cwd, settings)
        return modelDisplay(native, model, effort)
      })
      .finally(async () => {
        clearTimeout(timeout)
        this.previews.delete(key)
        await client.close()
      })
    this.previews.set(key, { client, result })
    return result
  }
  private async stored(assistant: string, id: string): Promise<Saved> {
    const key = assistant + ':' + id
    const cached = this.sessions.get(key)
    if (cached) return cached.state
    const { rows } = await this.db
      .sql()
      .query<Row>('SELECT payload FROM desktop_codex WHERE id=$1 AND assistant=$2', [id, assistant])
    if (!rows[0] || this.closed) throw Error('NOT_FOUND')
    return JSON.parse(unprotect(this.key, key, rows[0].payload))
  }
  private async load(assistant: string, id: string) {
    const key = assistant + ':' + id
    const cached = this.sessions.get(key)
    if (cached) return cached
    const state = await this.stored(assistant, id)
    const native = state.settings?.gateway ? null : await this.profile(state.profile)
    const session =
      this.sessions.get(key) ??
      new Session(
        state,
        native,
        (s) => this.save(assistant, s),
        () => this.textSkills(assistant),
        (owner, work) => this.exclusive(owner, work, true),
        this.deviceFactory(assistant, state),
      )
    return this.remember(key, session)
  }
  async resolveHandoff(profile: CodexProfile, choice: ModelChoice, readOnly = false) {
    if (this.oauth.has(profile) || this.changing.has(profile) || (profile === 'aria' && this.account))
      throw Error('HANDOFF_BLOCKED')
    const result = await resolveCodex(
      await this.profile(profile),
      await this.workspaceRoot(),
      profile,
      choice,
      readOnly,
    )
    this.check()
    if (this.closed) throw Error('CODEX_OFFLINE')
    return result
  }
  async createHandoff(
    assistant: string,
    id: string,
    handoffId: string,
    dest: CodexRecipient,
    chars: number,
    history?: { title?: string; archived?: boolean },
    directory?: HandoffDirectory,
  ) {
    this.check()
    if (!this.native || this.closed) throw Error('CODEX_MISSING')
    const workspace = await this.scratch(id)
    const s: Saved = {
      id,
      ...workspace,
      profile: dest.profile,
      settings: dest.settings,
      model: dest.model,
      handoffId,
      handoffPin: dest.stamp,
      mode: 'auto',
      scratch: true,
      updated: Date.now(),
      revision: 0,
      status: 'idle',
      waiting: false,
      truncated: false,
      title: history?.title || '接手的对话',
      ...(history?.title && { customTitle: true }),
      ...(history?.archived && { archived: true }),
      entries: history
        ? []
        : [{ id: 'handoff:' + handoffId, kind: 'notice', title: '', text: '交接自来源会话 · 摘要 ' + chars + ' 字' }],
    }
    try {
      const save = () => this.save(assistant, s, true)
      if (directory) await this.deviceFactory(assistant, s)().inheritDirectory(directory, save)
      else await save()
    } catch (error) {
      // Never remove a scratch directory when the outcome of a commit is unknown.
      if ((await this.inspectHandoff(assistant, id, handoffId)) === null) await this.release(s)
      throw error
    }
  }
  async retargetHandoff(
    assistant: string,
    id: string,
    handoffId: string,
    pin: string,
    dest: CodexRecipient,
    commit: (route: string) => Promise<void>,
  ) {
    const native = await this.profile(dest.profile)
    const session = await this.load(assistant, id)
    this.check()
    if (
      !native ||
      this.closed ||
      this.pending.has(session) ||
      this.oauth.has(dest.profile) ||
      this.changing.has(dest.profile) ||
      (dest.profile === 'aria' && this.account)
    )
      throw Error('HANDOFF_BLOCKED')
    if (session.state.handoffId !== handoffId || session.state.handoffPin !== pin) throw Error('STALE_REVISION')
    this.pending.add(session)
    try {
      await session.retargetHandoff(dest, native, async (next) => {
        const save = () => this.save(assistant, next, false, () => commit(dest.stamp))
        const files = session.devices?.snapshot.fileScope
        if (files && recipient(session.state) !== recipient(next))
          await this.deviceFactory(assistant, session.state)().moveDirectory(recipient(next), files, save)
        else await save()
      })
    } finally {
      this.pending.delete(session)
    }
  }
  async replaceGatewayHandoff(
    assistant: string,
    id: string,
    handoffId: string,
    pin: string,
    create: (state: Pick<Saved, 'title' | 'archived'>, remove: () => Promise<void>) => Promise<unknown>,
  ) {
    const session = await this.load(assistant, id)
    const s = session.state
    this.check()
    if (
      this.closed ||
      this.pending.has(session) ||
      !s.settings?.gateway ||
      s.handoffId !== handoffId ||
      s.handoffPin !== pin
    )
      throw Error('HANDOFF_BLOCKED')
    this.pending.add(session)
    try {
      await session.checkRetarget()
      await create(s, async () => {
        this.check()
        const result = await this.db
          .requireTransaction('replaceGatewayHandoff')
          .query('DELETE FROM desktop_codex WHERE id=$1 AND assistant=$2', [id, assistant])
        if (result.affectedRows !== 1) throw Error('STALE_REVISION')
      })
      this.sessions.delete(assistant + ':' + id)
      await session.close()
      await this.release(s)
    } finally {
      this.pending.delete(session)
    }
  }
  async inspectHandoff(assistant: string, id: string, handoffId: string, restart = false) {
    const { rows } = await this.db
      .sql()
      .query<Row>('SELECT payload FROM desktop_codex WHERE id=$1 AND assistant=$2', [id, assistant])
    if (!rows[0]) return null
    const s: Saved = JSON.parse(unprotect(this.key, assistant + ':' + id, rows[0].payload))
    if (s.id !== id || s.handoffId !== handoffId || !s.handoffPin) throw Error('RESULT_UNKNOWN')
    if (restart) await this.delivery?.observe(assistant, s, true)
    return { id: s.handoffPin, modelRouteId: s.handoffPin }
  }
  async handoffScope(assistant: string, id: string, handoffId: string, pin: string) {
    const session = await this.load(assistant, id)
    if (session.state.handoffId !== handoffId || session.state.handoffPin !== pin || this.pending.has(session))
      throw Error('STALE_REVISION')
    await session.devices?.checkHandoff()
    return { files: session.devices?.snapshot.fileScope, readOnly: session.state.settings?.permissions === 'read-only' }
  }
  async handoffSource(assistant: string, id: string, queued = false) {
    if (!uuid(id)) throw Error('INVALID_MESSAGE')
    const session = await this.load(assistant, id)
    this.check()
    const profile = session.state.profile ?? 'local'
    if (
      this.oauth.has(profile) ||
      this.changing.has(profile) ||
      (profile === 'aria' && this.account) ||
      this.pending.has(session) ||
      session.state.id !== id ||
      draft(session.state)
    )
      throw Error('HANDOFF_BLOCKED')
    const source = await session.handoffSource(queued)
    const files = session.devices?.snapshot.fileScope
    return {
      ...source,
      readOnly:
        session.state.settings?.permissions === 'read-only' ||
        session.state.mode === 'plan' ||
        session.state.mode === 'chat',
      ...(files && { directory: { conversationId: id, recipient: recipient(session.state), files } }),
      title: session.state.title,
      archived: !!session.state.archived,
      profile,
      ...(session.state.settings?.gateway && { gateway: session.state.settings.gateway.id }),
    }
  }
  private remember(key: string, session: Session) {
    // Only cache a small number of inactive transcripts. In-flight requests and unsaved state stay live.
    if (this.sessions.size >= 12) {
      for (const [old, other] of this.sessions) {
        if (
          old !== key &&
          !draft(other.state) &&
          !this.pending.has(other) &&
          !other.extensions.hasGrant &&
          this.oauth.get(other.state.profile ?? 'local')?.owner !== other.state.id &&
          other.disposable
        )
          this.sessions.delete(old)
        if (this.sessions.size < 12) break
      }
    }
    this.sessions.set(key, session)
    return session
  }
  // Profile changes affect every conversation using this CODEX_HOME, across both assistants.
  private async exclusive<T>(session: Session, task: () => Promise<T>, inTurn = false) {
    const profile = session.state.profile ?? 'local'
    const peers = [...this.sessions.values()].filter((s) => (s.state.profile ?? 'local') === profile)
    if (
      this.changing.has(profile) ||
      this.oauth.has(profile) ||
      (profile === 'aria' && this.account) ||
      peers.some((s) => (s === session ? !inTurn && s.busy : s.busy || this.pending.has(s)))
    )
      throw Error('CODEX_BUSY')
    this.changing.add(profile)
    try {
      await Promise.all(peers.filter((s) => !inTurn || s !== session).map((s) => s.resetClient()))
      this.check()
      if (this.closed) throw Error('CODEX_OFFLINE')
      return await task()
    } finally {
      this.changing.delete(profile)
    }
  }
  beforeSwitch() {
    if (
      this.changing.size ||
      this.oauth.size ||
      this.account ||
      this.pending.size ||
      [...this.sessions.values()].some((s) => s.busy)
    )
      throw Error('CODEX_BUSY')
    for (const { client } of this.previews.values()) void client.close()
    this.grants.clear()
    for (const s of this.sessions.values()) s.extensions.reset()
  }
  async request(input: WorkspaceRequest, project?: string, extension?: CodexTurnExtension) {
    const { method, url, assistant } = input
    const b = (input.body ?? {}) as Record<string, unknown>
    if (this.closed) throw Error('CODEX_OFFLINE')
    if (method === 'GET' && url === 'agent/list')
      return {
        available: !!this.native,
        compatibility: this.cli,
        items: await this.list(assistant),
      }
    if (method !== 'POST') throw Error('INVALID_MESSAGE')
    if (
      b.gatewayOrigin !== undefined ||
      b.gateway !== undefined ||
      (b.settings as { gateway?: unknown } | null)?.gateway !== undefined ||
      url === 'agent/probeGateway'
    )
      throw Error('CODEX_GATEWAY_RETIRED')
    if (url === 'agent/defaults' || url === 'agent/models') {
      const list = url === 'agent/models'
      if (b.path !== undefined) throw Error('INVALID_MESSAGE')
      if (b.id === undefined) {
        if (b.profile !== 'aria' && b.profile !== 'local') throw Error('INVALID_MESSAGE')
        return this.preview(b.profile, list)
      }
      if (!uuid(b.id) || b.profile !== undefined) throw Error('INVALID_MESSAGE')
      const { state } = await this.load(assistant, b.id)
      if (!list && state.settings?.gateway) throw Error('INVALID_MESSAGE')
      return this.preview(state.profile ?? 'local', list, state.settings?.gateway ? undefined : state)
    }
    if (url === 'agent/project') {
      if (!this.native) throw Error('CODEX_MISSING')
      if (!project) throw Error('FORBIDDEN')
      const path = await realpath(project)
      const data = await realpath(this.directory)
      const isolatedHome = join(data, 'codex-agent')
      if (
        path === '/' ||
        path === this.native.home ||
        path === this.native.codexHome ||
        path === data ||
        path === isolatedHome ||
        path.startsWith(isolatedHome + '/') ||
        path === join(data, 'workspaces') ||
        path.startsWith(join(data, 'workspaces') + '/')
      )
        throw Error('CODEX_PROJECT')
      const grant = randomUUID()
      const stamp = await identity(path)
      this.check()
      this.grants.set(assistant, { grant, path, identity: stamp, expires: Date.now() + 600000 })
      return { grant, path }
    }
    if (url === 'agent/create') {
      if (b.id !== undefined || b.handoffId !== undefined) throw Error('INVALID_MESSAGE')
      if (!this.native) throw Error('CODEX_MISSING')
      if (b.profile !== undefined && b.profile !== 'aria' && b.profile !== 'local') throw Error('INVALID_MESSAGE')
      const scratch = b.workspace === 'scratch'
      if (
        b.path !== undefined ||
        (b.workspace !== undefined && !scratch) ||
        (scratch && (b.grant !== undefined || b.initialMode !== undefined)) ||
        (b.initialMode !== undefined && b.initialMode !== 'plan' && b.initialMode !== 'execute')
      )
        throw Error('INVALID_MESSAGE')
      const native = await this.profile(b.profile ?? 'local')
      this.check()
      const id = randomUUID()
      const g = scratch ? await this.scratch(id) : await this.takeGrant(assistant, b)
      const state: Saved = {
        id,
        scratch,
        mode: b.initialMode ?? 'auto',
        path: g.path,
        profile: b.profile ?? 'local',
        identity: g.identity,
        title: '新对话',
        updated: Date.now(),
        model: '',
        entries: [],
        revision: 0,
        status: 'idle',
        waiting: false,
        truncated: false,
      }
      try {
        this.check()
        if (this.closed) throw Error('CODEX_OFFLINE')
        if (scratch) {
          const session = new Session(
            state,
            native,
            (s) => this.save(assistant, s),
            () => this.textSkills(assistant),
            (owner, work) => this.exclusive(owner, work, true),
            this.deviceFactory(assistant, state),
          )
          this.remember(assistant + ':' + id, session)
          return session.snapshot()
        }
        await this.save(assistant, state)
        return summary(state)
      } catch (e) {
        await this.release(state)
        throw e
      }
    }
    if (!uuid(b.id)) throw Error('INVALID_MESSAGE')
    if (url === 'agent/transcript') {
      // Reading history must not activate an idle session or load its provider.
      const state = await this.stored(assistant, b.id)
      this.check()
      if (this.closed || draft(state)) throw Error('NOT_FOUND')
      const entries = state.entries
        .filter(
          (e) =>
            !e.agent &&
            !e.networkRetries &&
            (e.kind === 'user' || e.kind === 'answer' || (e.kind === 'plan' && e.title === '建议方案')),
        )
        .map(({ id, kind, title, text }) => ({ id, kind, title, text }))
      return { id: b.id, entries, truncated: state.truncated }
    }
    const session = await this.load(assistant, b.id)
    this.check()
    if (this.closed || this.sessions.get(assistant + ':' + b.id) !== session) throw Error('NOT_FOUND')
    if (url === 'agent/poll') return session.poll(b.revision)
    // Historical recipients are read-only except for recovery, cleanup and resolving pending approvals.
    if (
      session.state.settings?.gateway &&
      ![
        'agent/history',
        'agent/remove',
        'agent/discard',
        'agent/stop',
        'agent/decide',
        'agent/permission',
        'agent/calendar',
        'agent/recover',
      ].includes(url) &&
      !(url === 'agent/directory' && (b.change as { directory?: unknown } | null)?.directory === null)
    )
      throw Error('CODEX_GATEWAY_RETIRED')
    const profile = session.state.profile ?? 'local'
    const isolated = profile === 'aria'
    const oauth = this.oauth.get(profile)
    if (url === 'agent/authorize' || url === 'agent/cancelOAuth') {
      if (oauth?.owner !== b.id || !oauth.matches(b.key)) throw Error('CODEX_OAUTH')
      if (url === 'agent/cancelOAuth') await oauth.close()
      else {
        if (b.confirm !== true) throw Error('FORBIDDEN')
        await oauth.authorize()
      }
      return null
    }
    if (url === 'agent/cancelLogin') {
      if (this.account?.owner !== b.id) throw Error('STALE_REVISION')
      this.account.cancel()
      return null
    }
    const control = session.busy && ['agent/stop', 'agent/decide', 'agent/permission', 'agent/calendar'].includes(url)
    if (oauth || (this.changing.has(profile) && !control) || this.pending.has(session) || (isolated && this.account))
      throw Error('CODEX_BUSY')
    this.pending.add(session)
    try {
      switch (url) {
        case 'agent/directory':
          if (session.busy || session.state.revision !== b.revision) throw Error('STALE_REVISION')
          await session.devices!.select(b.change as import('@aria/contracts').FileScopeChange)
          break
        case 'agent/permission':
          await session.devices!.decide(b.action as import('@aria/contracts').PermissionAction)
          break
        case 'agent/calendar':
          await session.devices!.act(b.action as import('@aria/contracts').WriteAction)
          break
        case 'agent/login':
        case 'agent/logout': {
          if (!isolated || b.confirm !== true) throw Error('FORBIDDEN')
          const native = await this.profile('aria')
          this.check()
          if (!native || this.closed) throw Error('CODEX_MISSING')
          const sessions = [...this.sessions.values()].filter((s) => s.state.profile === 'aria')
          if (this.account || sessions.some((s) => s.busy || (s !== session && this.pending.has(s))))
            throw Error('CODEX_BUSY')
          const change = new AccountChange(session.state.id, native)
          this.account = change
          try {
            await Promise.all(sessions.map((s) => s.resetClient()))
            if (this.closed) throw Error('CODEX_OFFLINE')
            sessions.forEach((s) => s.extensions.reset())
            await change.run(url === 'agent/login' ? 'login' : 'logout')
            return null
          } finally {
            await change.close()
            this.account = undefined
          }
        }
        case 'agent/attach': {
          if (!session.state.scratch || session.busy || b.revision !== session.state.revision)
            throw Error('STALE_REVISION')
          const grant = await this.takeGrant(assistant, b)
          const previous = { ...session.state }
          await session.attach(grant)
          await this.release(previous)
          break
        }
        case 'agent/resources':
          return await session.resources()
        case 'agent/native':
          return await session.nativeCatalog()
        case 'agent/copyFork':
          if (b.confirm !== true) throw Error('FORBIDDEN')
          await session.copyFork(b.revision)
          return null
        case 'agent/review':
        case 'agent/compact':
          await session.nativeAction(url === 'agent/review' ? 'review' : 'compact', b.revision)
          break
        case 'agent/fork': {
          if (session.busy || b.revision !== session.state.revision || !session.state.threadId)
            throw Error('STALE_REVISION')
          const id = randomUUID()
          const { path, identity, scratch } = session.state
          const workspace = scratch ? await this.scratch(id) : { path, identity }
          try {
            const fork = await session.fork(id, workspace, b.revision)
            this.check()
            if (this.closed) throw Error('CODEX_OFFLINE')
            await this.save(assistant, fork)
            return summary(fork)
          } catch (e) {
            if (scratch) await this.release({ ...session.state, ...workspace, id })
            throw e
          }
        }
        case 'agent/plugins':
          return await session.extensions.plugins(b.refresh === true)
        case 'agent/previewPlugin':
          return await session.extensions.preview(b.key)
        case 'agent/installPlugin':
          if (b.confirm !== true) throw Error('FORBIDDEN')
          return await this.exclusive(session, () => session.extensions.install(b.confirmation))
        case 'agent/apps':
          return await this.exclusive(session, () => session.extensions.apps())
        case 'agent/connectApp':
          if (b.confirm !== true) throw Error('FORBIDDEN')
          return await this.exclusive(session, async () => {
            if ((await identity(session.state.path)) !== session.state.identity) throw Error('ROOT_CHANGED')
            await session.extensions.connect(b.key)
            return null
          })
        case 'agent/prepareOAuth':
          return await this.exclusive(session, async () => {
            const scope = session.extensions.scope()
            const native = await this.profile(profile)
            if (!native || this.closed) throw Error('CODEX_OFFLINE')
            if ((await identity(session.state.path)) !== session.state.identity) throw Error('ROOT_CHANGED')
            if (this.closed) throw Error('CODEX_OFFLINE')
            const attempt: McpAuthorization = new McpAuthorization(session.state.id, native, session.state.path, () => {
              if (this.oauth.get(profile) === attempt) this.oauth.delete(profile)
            })
            this.oauth.set(profile, attempt)
            return attempt.prepare(b.key, scope, session.state.settings)
          })
        case 'agent/servers':
          return await session.servers()
        case 'agent/recover': {
          if (b.confirm !== true || (b.profile !== 'aria' && b.profile !== 'local')) throw Error('INVALID_MESSAGE')
          const target = b.profile
          const native = await this.profile(target)
          if (!native) throw Error('CODEX_MISSING')
          const check = () => {
            this.check()
            if (
              this.closed ||
              this.changing.has(target) ||
              this.oauth.has(target) ||
              (target === 'aria' && this.account)
            )
              throw Error('CODEX_BUSY')
          }
          check()
          const workspace =
            session.state.settings?.gateway && !session.state.scratch ? await this.scratch(session.state.id) : undefined
          try {
            await session.recover(
              b.settings,
              b.revision,
              target,
              native,
              async (next, files) => {
                const save = () => {
                  check()
                  return this.save(assistant, next)
                }
                if (files && recipient(session.state) !== recipient(next))
                  await this.tools(assistant, next.id, recipient(session.state)).moveDirectory(
                    recipient(next),
                    files,
                    save,
                  )
                else await save()
              },
              workspace,
            )
          } catch (error) {
            if (workspace && !session.state.scratch)
              await this.release({ ...session.state, ...workspace, scratch: true })
            throw error
          }
          break
        }
        case 'agent/configure':
          await session.configure(b.settings, b.revision)
          break
        case 'agent/steer':
        case 'agent/send':
          if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 32000 || !uuid(b.messageId))
            throw Error('INVALID_MESSAGE')
          if (url === 'agent/steer') await session.steer(b.runId, b.messageId, b.text.trim())
          else {
            if (b.retryOf !== undefined && !uuid(b.retryOf)) throw Error('INVALID_MESSAGE')
            const replay = session.state.lastMessageId === b.messageId
            if (!replay && session.state.entries.some((e) => e.kind === 'user' && e.id === b.messageId))
              throw Error('ID_REUSED')
            if (session.state.handoffId && !replay && this.delivery) {
              const row = await this.delivery.pending(assistant, session.state.id)
              if (row) {
                const dest = await this.resolveHandoff(
                  profile,
                  currentChoice(row),
                  session.state.settings?.permissions === 'read-only',
                )
                extension = await this.delivery.prepare(assistant, session.state, b.messageId, dest, extension)
              }
            }
            await session.send(
              b.text.trim(),
              b.messageId,
              b.revision,
              b.skills ?? [],
              b.mode,
              b.images,
              extension,
              b.retryOf,
            )
            if (!replay) await this.usage.count(assistant, 'turns').catch(() => {})
          }
          break
        case 'agent/decide':
          if (!uuid(b.key) || typeof b.accept !== 'boolean') throw Error('INVALID_MESSAGE')
          session.decide(b.key, b.accept, b.answers)
          break
        case 'agent/stop':
          await session.stop(b.runId)
          break
        case 'agent/discard':
          // A navigation cleanup can arrive after the first send. Never drop a real conversation.
          if (!draft(session.state)) throw Error('STALE_REVISION')
          await session.devices?.remove()
          await session.close()
          this.sessions.delete(assistant + ':' + b.id)
          await this.release(session.state)
          return null
        case 'agent/history':
          if (draft(session.state)) throw Error('NOT_FOUND')
          await session.organize(historyChange(b.change))
          return null
        case 'agent/remove':
          if (b.confirm !== true || session.busy || b.revision !== session.state.revision) throw Error('STALE_REVISION')
          await session.devices?.remove()
          await session.close()
          await this.db.transaction(async () => {
            await this.onRemove?.(assistant, session.state.id)
            await this.db.sql().query('DELETE FROM desktop_codex WHERE id=$1 AND assistant=$2', [b.id, assistant])
          })
          this.sessions.delete(assistant + ':' + b.id)
          await this.release(session.state)
          return null
        default:
          throw Error('INVALID_MESSAGE')
      }
      return session.snapshot()
    } finally {
      this.pending.delete(session)
    }
  }
  async close() {
    this.closed = true
    await Promise.all([...this.previews.values()].map(({ client }) => client.close()))
    await Promise.all([...this.oauth.values()].map((attempt) => attempt.close()))
    await this.account?.close()
    await Promise.all(
      [...this.sessions.values()].map(async (s) => {
        await s.close()
        if (draft(s.state)) {
          await s.devices?.remove()
          await this.release(s.state)
        }
      }),
    )
    this.sessions.clear()
  }
}
