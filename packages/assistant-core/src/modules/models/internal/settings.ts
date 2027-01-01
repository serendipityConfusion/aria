import { randomUUID } from 'node:crypto'
import type { Scope } from '../../../platform/scope.js'
import type {
  ConversationModel,
  LocalModelBudget,
  ConversationModelChange,
  ModelDraft,
  ModelEntry,
  ModelChange,
  ModelPanel,
  ModelRoute,
  Principal,
} from '@aria/contracts'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import { protect, unprotect } from '../../../platform/sealed.js'
import { fingerprint } from '../../../platform/hash.js'
import { endpoint } from '../../../platform/outbound.js'
import type { ModelSettingsAudit, ModelSettingsEvent } from '../contract/index.js'
import { configuredProvider, modelModes, profilePrefix } from './config.js'
import { noModel, type Provider } from './provider.js'
import { validTimeout } from '@aria/contracts/model-timeout'
import { ClientModels, validBudget } from './client.js'
import { effortIssue, reasoningFor, relayEfforts, validReasoning } from '@aria/contracts/reasoning'
import { Models } from './models.js'

export const settingsMigrations: Migration[] = [
  {
    id: 'models/003_settings',
    statements: ['CREATE TABLE model_settings(user_id text PRIMARY KEY,revision int NOT NULL, payload jsonb)'],
  },
  {
    id: 'models/004_conversation_routes',
    statements: [
      'CREATE TABLE model_conversation_routes(conversation_id text PRIMARY KEY,user_id text NOT NULL,assistant_id text NOT NULL,entry_id text NOT NULL)',
    ],
  },
  {
    id: 'models/005_client_budget',
    statements: ['ALTER TABLE model_conversation_routes ADD COLUMN client_budget jsonb'],
  },
]
type Pin = { assistant_id: string; entry_id: string; client?: Entry }
type Saved = ModelDraft & { id: string; apiKey: string; credentialId: string }
type State = { profiles: Saved[]; defaults: ModelRoute; assistants: Record<string, ModelRoute> }
type Entry = { provider: Provider; models: Models; view: Omit<ModelEntry, 'inUse' | 'usage' | 'conversationCount'> }
type Config = { env: NodeJS.ProcessEnv; key: Buffer }

const inherit = { main: null, compact: null }
const invalid = (): never => {
  throw Error('INVALID_MODEL_CONFIG')
}
const fields = (o: object, names: string[]) =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => names.includes(k))
const text = (value: unknown, max: number) =>
  typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
const origins = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
const unique = (values: string[]) => [...new Set(values)]
function envEntry(db: Database, p: Provider): Entry {
  const models = new Models(db, p)
  const { contextWindow, maxOutputTokens } = models.profile()
  return {
    provider: p,
    models,
    view: {
      id: p.profileId,
      name: p.profileId === 'demo' ? '本地演示' : '服务端 · ' + p.profileId,
      format: p.profileId,
      source: 'server',
      ...(p.reasoning && { reasoning: { provider: p.reasoning } }),
      ...(p.temperature !== undefined && { temperature: p.temperature }),
      ...(p.timeoutSeconds && { timeoutSeconds: p.timeoutSeconds }),
      model: p.model,
      baseUrl: p.destination ?? 'local',
      contextWindow,
      maxOutputTokens,
      proxy: p.proxied ? '服务端代理' : '',
      hasApiKey: p.profileId !== 'demo',
      hasProxyAuth: false,
    },
  }
}
function savedEntry(db: Database, p: Saved, privateOrigins: string): Entry {
  const { apiKey, proxyAuth, credentialId, ...view } = p
  const prefix = profilePrefix(p.format)
  const provider = configuredProvider(
    {
      ARIA_ALLOWED_PRIVATE_ORIGINS: privateOrigins,
      [prefix + 'MODEL']: p.model,
      [prefix + 'BASE_URL']: p.baseUrl,
      [prefix + 'API_KEY']: apiKey,
      [prefix + 'CONTEXT_WINDOW']: String(p.contextWindow),
      [prefix + 'TEMPERATURE']: p.temperature?.toString(),
      [prefix + 'TIMEOUT_SECONDS']: p.timeoutSeconds?.toString(),
      [prefix + 'MAX_OUTPUT_TOKENS']: String(p.maxOutputTokens),
      [prefix + 'VERSION']: p.anthropicVersion,
      [prefix + 'PROXY']: p.proxy,
      [prefix + 'PROXY_AUTH']: proxyAuth ?? undefined,
    },
    p.format,
    p.reasoning,
  )
  if (p.reasoningEffort) provider.reasoningEffort = p.reasoningEffort
  provider.recipient = fingerprint([provider.recipient, credentialId])
  return {
    provider,
    models: new Models(db, provider),
    view: { ...view, source: 'saved', hasApiKey: true, hasProxyAuth: !!proxyAuth },
  }
}

function selection(route: ModelRoute, parent: { main: string; compact: string }) {
  const main = route.main ?? parent.main
  const compact = route.compact === 'follow' ? main : (route.compact ?? (route.main === null ? parent.compact : main))
  return { main, compact }
}

export class ModelRegistry {
  private readonly empty: Entry
  private state: State = { profiles: [], defaults: inherit, assistants: {} }
  private entries = new Map<string, Entry>()
  private revision = 0
  private readonly pins = new Map<string, Pin>()
  readonly clients = new ClientModels()
  private readonly environment: { main: string; compact: string }
  private readonly allowedOrigins: string[]
  private readonly allowedProxies: string[]
  private readonly privateOrigins: string
  private changing = false
  constructor(
    private db: Database,
    private user: string,
    private assistants: string[],
    private audit: ModelSettingsAudit,
    primary: Provider,
    summary: Provider,
    private config?: Config,
    private readonly desktop = false,
  ) {
    this.privateOrigins = config?.env.ARIA_ALLOWED_PRIVATE_ORIGINS ?? ''
    const local = origins(this.privateOrigins)
    this.allowedOrigins = unique([
      'https://api.openai.com',
      'https://api.anthropic.com',
      ...local,
      ...origins(config?.env.ARIA_ALLOWED_MODEL_ORIGINS),
    ])
    this.allowedProxies = unique([...local, ...origins(config?.env.ARIA_ALLOWED_PROXY_ORIGINS)])
    for (const origin of [...this.allowedOrigins, ...this.allowedProxies]) {
      const u = URL.parse(origin)
      if (!u || u.origin !== origin || !['http:', 'https:'].includes(u.protocol)) throw Error('INVALID_MODEL_ORIGIN')
    }
    this.empty = envEntry(db, noModel)
    if (primary.profileId !== noModel.profileId) this.entries.set(primary.profileId, envEntry(db, primary))
    const compact = primary !== summary && summary.profileId === primary.profileId ? 'env-compact' : summary.profileId
    if (summary !== primary && summary.profileId !== noModel.profileId) {
      const entry = envEntry(db, summary)
      this.entries.set(compact, { ...entry, view: { ...entry.view, id: compact } })
    }
    this.environment = { main: primary.profileId, compact }
    for (const mode of modelModes) {
      if (!this.entries.has(mode) && config?.env[profilePrefix(mode) + 'API_KEY']?.trim()) {
        this.entries.set(mode, envEntry(db, configuredProvider(config.env, mode)))
      }
    }
  }
  private validate(d: ModelDraft, old?: Saved, loading = false): Saved {
    if (
      !fields(d, [
        'id',
        'name',
        'format',
        'baseUrl',
        'model',
        'apiKey',
        'proxy',
        'proxyAuth',
        'contextWindow',
        'maxOutputTokens',
        'temperature',
        'timeoutSeconds',
        'anthropicVersion',
        'reasoningEffort',
        'reasoning',
      ]) ||
      (d.id !== undefined && !old) ||
      !text(d.name, 64) ||
      !text(d.model, 160) ||
      !validReasoning(d.format, d.reasoning) ||
      (d.reasoningEffort !== undefined && !relayEfforts(d.format).includes(d.reasoningEffort)) ||
      !text(d.baseUrl, 1024) ||
      !modelModes.some((format) => format === d.format) ||
      typeof d.proxy !== 'string' ||
      d.proxy.length > 1024 ||
      (d.apiKey !== undefined && typeof d.apiKey !== 'string') ||
      (d.proxyAuth !== undefined && d.proxyAuth !== null && typeof d.proxyAuth !== 'string') ||
      (d.temperature !== undefined && (!Number.isFinite(d.temperature) || d.temperature < 0 || d.temperature > 1)) ||
      (d.timeoutSeconds !== undefined && !validTimeout(d.timeoutSeconds)) ||
      !Number.isSafeInteger(d.contextWindow) ||
      !Number.isSafeInteger(d.maxOutputTokens) ||
      d.contextWindow > 2147483647 ||
      d.maxOutputTokens < 1 ||
      d.maxOutputTokens >= d.contextWindow
    )
      invalid()
    const version = d.anthropicVersion ?? '2023-06-01'
    if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version)) invalid()
    const allow = origins(this.privateOrigins)
    const target = endpoint(d.baseUrl.trim(), allow).url
    const proxy = d.proxy.trim() ? endpoint(d.proxy.trim(), allow, true).url.origin : ''
    if (!this.allowedOrigins.includes(target.origin) || (proxy && !this.allowedProxies.includes(proxy)))
      throw Error('ENDPOINT_DENIED')
    const baseUrl = target.href.replace(/\/+$/, '')
    // A catalog refresh must not make older encrypted configurations unreadable.
    if (!loading && d.reasoningEffort) {
      const controls = reasoningFor({ ...d, baseUrl, model: d.model.trim() })
      if (effortIssue(controls, d.reasoningEffort, d.maxOutputTokens)) throw Error('INVALID_REASONING_EFFORT')
    }
    const reuse = old && old.format === d.format && old.baseUrl === baseUrl && old.proxy === proxy
    const apiKey = d.apiKey?.trim() || (reuse ? old.apiKey : '')
    if (!apiKey) throw Error('MODEL_KEY_REQUIRED')
    if (!text(apiKey, 8192) || !/^[\x21-\x7e]+$/.test(apiKey)) invalid()
    const proxyAuth =
      d.proxyAuth === null || !proxy ? null : d.proxyAuth || (old?.proxy === proxy ? (old.proxyAuth ?? null) : null)
    if (proxyAuth && (!text(proxyAuth, 4096) || !proxyAuth.includes(':'))) invalid()
    return {
      id: old?.id ?? randomUUID(),
      credentialId: reuse && old.apiKey === apiKey && old.proxyAuth === proxyAuth ? old.credentialId : randomUUID(),
      name: d.name.trim(),
      ...(d.reasoningEffort ? { reasoningEffort: d.reasoningEffort } : {}),
      ...(d.reasoning && { reasoning: d.reasoning }),
      model: d.model.trim(),
      format: d.format,
      apiKey,
      proxy,
      proxyAuth,
      baseUrl,
      contextWindow: d.contextWindow,
      maxOutputTokens: d.maxOutputTokens,
      ...(d.temperature !== undefined && { temperature: d.temperature }),
      ...(d.timeoutSeconds !== undefined && { timeoutSeconds: d.timeoutSeconds }),
      ...(d.format === 'anthropic' ? { anthropicVersion: version } : {}),
    }
  }
  async init() {
    await this.db
      .sql()
      .query('INSERT INTO model_settings(user_id,revision) VALUES($1,0) ON CONFLICT DO NOTHING', [this.user])
    const row = (
      await this.db
        .sql()
        .query<{ revision: number; payload: Record<string, unknown> | null }>(
          'SELECT revision,payload FROM model_settings WHERE user_id=$1',
          [this.user],
        )
    ).rows[0]!
    this.revision = row.revision
    const selections = await this.db.sql().query<{
      conversation_id: string
      assistant_id: string
      entry_id: string
      client_budget: LocalModelBudget | null
    }>('SELECT conversation_id,assistant_id,entry_id,client_budget FROM model_conversation_routes WHERE user_id=$1', [this.user])
    for (const row of selections.rows) {
      const { conversation_id, assistant_id, entry_id, client_budget } = row
      const scope = { userId: this.user, assistantId: assistant_id, conversationId: conversation_id }
      this.pins.set(conversation_id, this.makePin(scope, entry_id, client_budget))
    }
    if (row.payload) {
      if (!this.config) throw Error('INVALID_MODEL_KEY')
      try {
        this.state = JSON.parse(unprotect(this.config.key, this.user + ':models:' + this.revision, row.payload))
        for (const stored of this.state.profiles) {
          const { credentialId, ...draft } = stored
          const validated = this.validate(draft, stored, true)
          this.entries.set(stored.id, savedEntry(this.db, validated, this.privateOrigins))
        }
        // An old explicit demo route must not start following a real deployment
        // model. Leave that route empty until the owner selects a replacement.
        if (!this.entries.has('demo')) {
          for (const route of [this.state.defaults, ...Object.values(this.state.assistants)]) {
            if (route.main === 'demo') route.main = noModel.profileId
            if (route.compact === 'demo') route.compact = noModel.profileId
          }
        }
        this.validateRoutes(this.state, this.entries)
      } catch {
        throw Error('MODEL_SETTINGS_UNAVAILABLE')
      }
    }
  }
  private validateRoutes(s: State, entries: Map<string, Entry>) {
    for (const route of [s.defaults, ...Object.values(s.assistants)]) {
      if (route.main !== null && route.main !== noModel.profileId && !entries.has(route.main)) invalid()
      if (
        route.compact !== null &&
        route.compact !== 'follow' &&
        route.compact !== noModel.profileId &&
        !entries.has(route.compact)
      )
        invalid()
    }
  }
  private assert(p: Principal) {
    if (p.userId !== this.user || !this.assistants.includes(p.assistantId)) throw Error('PERMISSION_DENIED')
  }
  private makePin(scope: Scope, entry_id: string, budget?: LocalModelBudget | null): Pin {
    const pin: Pin = { entry_id, assistant_id: scope.assistantId }
    if (budget && validBudget(entry_id, budget)) {
      pin.client = envEntry(this.db, this.clients.provider(scope, entry_id, budget))
      pin.client.view = { ...pin.client.view, id: entry_id, name: '本机模型', hasApiKey: false }
    }
    return pin
  }
  private pin(scope: Scope) {
    this.assert(scope)
    const pin = this.pins.get(scope.conversationId)
    if (pin && pin.assistant_id !== scope.assistantId) throw Error('NOT_FOUND')
    return pin
  }
  forScope(scope: Scope) {
    return this.resolvePin(scope, this.pin(scope))
  }
  private resolvePin(scope: Scope, pin?: Pin) {
    let entries = pin?.client ? new Map([[pin.entry_id, pin.client]]) : this.entries
    // Keep orphaned pins readable and stoppable without routing their history to another model.
    if (pin && !entries.has(pin.entry_id)) {
      const entry = envEntry(this.db, {
        profileId: 'unavailable',
        model: '模型不可用',
        recipient: fingerprint(['unavailable', pin.entry_id]),
        async request() {
          throw Error('PROFILE_CHANGED')
        },
      })
      entries = new Map([[pin.entry_id, entry]])
    }
    return this.resolve(scope.assistantId, this.state, entries, pin?.entry_id ?? null)
  }
  conversation(scope: Scope): ConversationModel {
    const pin = this.pin(scope)
    const id = pin?.entry_id ?? null
    if (id && !pin?.client && !this.entries.has(id)) {
      return {
        id,
        name: '模型不可用',
        model: '模型不可用',
        profile: 'unavailable',
        destination: '请重新选择模型',
        destinations: [],
        modelRouteId: fingerprint(['unavailable', id]),
        deviceAllowed: false,
      }
    }
    const r = this.forScope(scope)
    return {
      id,
      name: r.main.view.name,
      inputBudget: r.main.view.contextWindow - r.main.view.maxOutputTokens,
      model: r.main.view.model,
      profile: r.primary.profileId,
      ...(r.main.view.reasoningEffort ? { reasoningEffort: r.main.view.reasoningEffort } : {}),
      destination: r.destination,
      destinations: unique(
        [r.main.provider.destination, r.compact.provider.destination].filter(
          (value): value is string => !!value && value !== 'local',
        ),
      ),
      modelRouteId: r.recipient,
      deviceAllowed: r.recipient === this.resolve(scope.assistantId).recipient,
    }
  }
  async select(
    scope: Scope,
    action: ConversationModelChange,
    apply: (
      write: () => Promise<{
        fromModel: string
        fromProvider: string
        toModel: string
        toProvider: string
      } | null>,
      swap: () => void,
    ) => Promise<void>,
    commit?: (route: string) => Promise<void>,
  ) {
    this.assert(scope)
    if (
      !fields(action, ['id', 'confirm', 'revision', 'modelRouteId', 'local']) ||
      action.confirm !== true ||
      !Number.isSafeInteger(action.revision) ||
      typeof action.modelRouteId !== 'string' ||
      (action.local !== undefined
        ? !validBudget(action.id, action.local)
        : action.id !== null && !this.entries.has(action.id))
    )
      invalid()
    if (action.id === null && this.resolve(scope.assistantId).primary.profileId === noModel.profileId)
      throw Error('MODEL_REQUIRED')
    if (this.changing || action.revision !== this.revision) throw Error('STALE_REVISION')
    this.changing = true
    const { conversationId, assistantId, userId } = scope
    const { id } = action
    try {
      const pin = id === null ? undefined : this.makePin(scope, id, action.local)
      await apply(
        async () => {
          const before = this.conversation(scope)
          if (before.modelRouteId !== action.modelRouteId) throw Error('PROFILE_CHANGED')
          const next = this.resolvePin(scope, pin)
          const sql = this.db.requireTransaction('models.select')
          if (id === null)
            await sql.query(
              'DELETE FROM model_conversation_routes WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
              [conversationId, userId, assistantId],
            )
          else
            await sql.query(
              'INSERT INTO model_conversation_routes(conversation_id,user_id,assistant_id,entry_id,client_budget) VALUES($1,$2,$3,$4,$5) ON CONFLICT (conversation_id) DO UPDATE SET entry_id=EXCLUDED.entry_id,client_budget=EXCLUDED.client_budget',
              [conversationId, userId, assistantId, id, action.local ? JSON.stringify(action.local) : null],
            )
          await this.audit.security(
            userId,
            'model.conversation',
            this.revision,
            assistantId,
            JSON.stringify({ conversationId, id }),
          )
          // Keep the confirmed handoff and route in the same transaction.
          await commit?.(next.recipient)
          // The timeline receives public labels only, never route bindings, endpoints or keys.
          return before.modelRouteId === next.recipient
            ? null
            : {
                fromModel: before.model,
                fromProvider: before.profile,
                toModel: next.main.view.model,
                toProvider: next.primary.profileId,
              }
        },
        () => {
          if (!pin) this.pins.delete(conversationId)
          else this.pins.set(conversationId, pin)
        },
      )
      return { conversationId, conversationModel: this.conversation(scope) }
    } finally {
      this.changing = false
    }
  }
  async removeConversation(scope: Scope) {
    await this.db
      .requireTransaction('models.removeRoute')
      .query('DELETE FROM model_conversation_routes WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3', [
        scope.conversationId,
        scope.userId,
        scope.assistantId,
      ])
  }
  forget(scope: Scope) {
    this.pins.delete(scope.conversationId)
  }
  resolve(id: string, state = this.state, entries = this.entries, pin: string | null = null) {
    if (!this.assistants.includes(id)) throw Error('PERMISSION_DENIED')
    if (pin && !entries.has(pin)) throw Error('MODEL_UNAVAILABLE')
    const effective = pin
      ? { main: pin, compact: pin }
      : selection(state.assistants[id] ?? inherit, selection(state.defaults, this.environment))
    const main = entries.get(effective.main) ?? this.empty,
      compact = entries.get(effective.compact) ?? this.empty
    const primary = main.models.profile(),
      summaryBudget = compact.models.profile()
    const recipient = main === compact ? primary.recipient : fingerprint([primary.recipient, summaryBudget.recipient])
    const label = (e: Entry) =>
      e === this.empty
        ? '未选择模型'
        : [e.provider.profileId, e.provider.destination ?? 'local', e.provider.model].join(' / ')
    return {
      main,
      compact,
      effective,
      primary,
      summaryBudget,
      recipient,
      destination: label(main) + (main === compact ? '' : ' · 压缩入口 ' + label(compact)),
    }
  }
  policy(state = this.state, entries = this.entries) {
    const rows = this.assistants.map((id) => this.resolve(id, state, entries))
    const first = rows[0]!
    const same = rows.every((r) => r.recipient === first.recipient)
    return {
      ...(rows.every((r) => r.main === this.empty && r.compact === this.empty) ? { previousDemo: true } : {}),
      recipient: same ? first.recipient : fingerprint(rows.map((r) => r.recipient)),
      destination:
        (this.desktop ? '本机 → ' : 'Aria 服务端 → ') +
        (same
          ? first.destination
          : rows.map((r, i) => (i === 0 ? '工作助手' : '生活助手') + ' · ' + r.destination).join('；')),
    }
  }
  private usage(id: string): ModelEntry['usage'] {
    const defaults = selection(this.state.defaults, this.environment)
    return [
      { scope: 'default', ...defaults },
      ...this.assistants.map((scope) => ({ scope, ...selection(this.state.assistants[scope] ?? inherit, defaults) })),
    ]
      .filter((row) => row.main === id || row.compact === id)
      .map((row) => ({ scope: row.scope, main: row.main === id, compact: row.compact === id }))
  }
  private count(id: string) {
    let count = 0
    for (const pin of this.pins.values()) if (pin.entry_id === id) count++
    return count
  }
  private used(id: string) {
    return (
      this.count(id) > 0 ||
      [this.state.defaults, ...Object.values(this.state.assistants)].some((r) => r.main === id || r.compact === id)
    )
  }
  async list(p: Principal): Promise<ModelPanel> {
    this.assert(p)
    const history = await this.audit.modelHistory(this.user)
    return {
      revision: this.revision,
      localModels: true,
      profiles: Array.from(this.entries, ([id, e]) => ({
        ...e.view,
        modelRouteId: e.models.profile().recipient,
        conversationCount: this.count(id),
        inUse: this.used(id),
        usage: this.usage(id),
      })),
      defaults: { ...this.state.defaults },
      assistant: { ...(this.state.assistants[p.assistantId] ?? inherit) },
      environment: { ...this.environment },
      effective: this.resolve(p.assistantId).effective,
      allowedOrigins: this.allowedOrigins,
      allowedProxies: this.allowedProxies,
      history,
    }
  }
  async probe(p: Principal, id: string, revision: number) {
    this.assert(p)
    if (revision !== this.revision) throw Error('STALE_REVISION')
    const entry = this.entries.get(id)
    if (!entry || entry.view.source !== 'saved') throw Error('NOT_FOUND')
    return entry.models.probe()
  }
  async change(
    p: Principal,
    action: ModelChange,
    apply: (
      write: () => Promise<void>,
      swap: () => void,
      recipient: string,
      changed: boolean,
      needsIdle: boolean,
    ) => Promise<void>,
  ) {
    this.assert(p)
    if (!this.config) throw Error('INVALID_MODEL_KEY')
    if (!action || !Number.isSafeInteger(action.revision)) invalid()
    if (this.changing || action.revision !== this.revision) throw Error('STALE_REVISION')
    this.changing = true
    let replacement: Entry | undefined, retired: Entry | undefined
    try {
      const state = structuredClone(this.state),
        entries = new Map(this.entries)
      let reference: string, event: ModelSettingsEvent
      if (action.kind === 'save') {
        if (!fields(action, ['kind', 'profile', 'revision', 'confirm']) || action.confirm !== true) invalid()
        const old = state.profiles.find((r) => r.id === action.profile?.id)
        const next = this.validate(action.profile, old)
        if (state.profiles.some((r) => r.id !== next.id && r.name === next.name)) throw Error('DUPLICATE_MODEL_NAME')
        if (!old && state.profiles.length >= 64) invalid()
        replacement = savedEntry(this.db, next, this.privateOrigins)
        retired = entries.get(next.id)
        entries.set(next.id, replacement)
        if (old) state.profiles[state.profiles.indexOf(old)] = next
        else state.profiles.push(next)
        event = 'model.saved'
        reference = next.id
      } else if (action.kind === 'delete') {
        if (
          !fields(action, ['kind', 'revision', 'id', 'replacementId', 'confirm']) ||
          action.confirm !== true ||
          !state.profiles.some((r) => r.id === action.id)
        )
          invalid()
        const { id, replacementId } = action
        if (replacementId === undefined) {
          if (this.used(id)) throw Error('MODEL_IN_USE')
          reference = id
        } else {
          if (!this.used(id) || id === replacementId || !entries.has(replacementId)) invalid()
          // 只替换直接引用，继承和跟随对话模型的设置保持原样。
          for (const route of [state.defaults, ...Object.values(state.assistants)]) {
            if (route.main === id) route.main = replacementId
            if (route.compact === id) route.compact = replacementId
          }
          reference = JSON.stringify({ id, replacementId, usage: this.usage(id) })
        }
        retired = entries.get(action.id)
        entries.delete(action.id)
        state.profiles = state.profiles.filter((e) => e.id !== action.id)
        event = 'model.deleted'
      } else if (action.kind === 'default' || action.kind === 'assistant') {
        if (!fields(action, ['kind', 'main', 'compact', 'revision', 'confirm']) || action.confirm !== true) invalid()
        if (action.main === noModel.profileId || action.compact === noModel.profileId) invalid()
        const route = { main: action.main, compact: action.compact }
        if (action.kind === 'default') state.defaults = route
        else state.assistants[p.assistantId] = route
        event = action.kind === 'default' ? 'model.default' : 'model.assistant'
        reference = JSON.stringify(route)
      } else return invalid()
      this.validateRoutes(state, entries)
      const revision = this.revision + 1
      const payload = protect(this.config.key, this.user + ':models:' + revision, JSON.stringify(state))
      const next = this.policy(state, entries)
      const changed = next.recipient !== this.policy().recipient
      const activeEdit = !!retired && this.used(retired.view.id)
      // Only probe connection changes to an active entry, after explicit confirmation.
      if (activeEdit && replacement && retired?.provider.recipient !== replacement.provider.recipient) {
        const probe = await replacement.models.probe()
        if (!probe.ok) throw Error('MODEL_TEST_FAILED')
      }
      await apply(
        async () => {
          const sql = this.db.requireTransaction('models.settings')
          const update = await sql.query(
            'UPDATE model_settings SET revision=$2,payload=$3 WHERE user_id=$1 AND revision=$4',
            [this.user, revision, JSON.stringify(payload), this.revision],
          )
          if (update.affectedRows !== 1) throw Error('STALE_REVISION')
          if (action.kind === 'delete' && action.replacementId) {
            await sql.query('UPDATE model_conversation_routes SET entry_id=$1 WHERE entry_id=$2 AND user_id=$3', [
              action.replacementId,
              action.id,
              this.user,
            ])
          }
          await this.audit.security(
            this.user,
            event,
            revision,
            action.kind === 'assistant' ? p.assistantId : undefined,
            reference,
          )
        },
        () => {
          if (action.kind === 'delete' && action.replacementId) {
            for (const pin of this.pins.values()) if (pin.entry_id === action.id) pin.entry_id = action.replacementId
          }
          this.entries = entries
          this.state = state
          this.revision = revision
          replacement = undefined
        },
        next.recipient,
        changed,
        changed || activeEdit,
      )
      await retired?.provider.close?.()
      return await this.list(p)
    } finally {
      this.changing = false
      await replacement?.provider.close?.()
    }
  }
  async close() {
    this.clients.close()
    for (const entry of this.entries.values()) await entry.provider.close?.()
  }
}
