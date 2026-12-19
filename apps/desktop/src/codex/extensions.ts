import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type {
  CodexApp,
  CodexConnections,
  CodexInstall,
  CodexMarketplace,
  CodexPlugin,
  CodexPluginPreview,
} from '@aria/contracts'
import { openBrowser } from './account.js'
import { browserUrl, pages } from './resources.js'
import type { CodexRpc, Frame } from './rpc.js'
import type { Saved } from './session.js'

type Row = Frame['params']
export type Inspect = <T>(fn: (client: CodexRpc) => Promise<T>) => Promise<T>
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const label = (v: unknown, max = 160) =>
  typeof v === 'string'
    ? v
        .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
        .trim()
        .slice(0, max)
    : ''
const allowed = (p: Row) =>
  p.installed === false &&
  p.availability === 'AVAILABLE' &&
  !p.disabledReason &&
  (p.installPolicy === 'AVAILABLE' || p.installPolicy === 'INSTALLED_BY_DEFAULT')

function appLink(value: unknown) {
  const url = browserUrl(value)
  return url?.origin === 'https://chatgpt.com' ? url : undefined
}

// Some plugins list required app IDs without the link. Resolve those IDs
// through Codex rather than building a website URL from plugin metadata.
async function fillLinks(client: CodexRpc, apps: Row[]) {
  const missing = apps.filter((a) => label(a.id) && !appLink(a.installUrl)).slice(0, 100)
  if (!missing.length) return
  const result = await client.call('app/read', { appIds: missing.map((a) => a.id) }, 6000).catch(() => null)
  for (const app of missing) {
    const match = result?.apps?.find((a: Row) => a.id === app.id)
    if (match && appLink(match.installUrl)) {
      app.name = match.name || app.name
      app.installUrl = match.installUrl
    }
  }
}

async function marketplace(client: CodexRpc, cwd: string, scope: string, refresh = false) {
  const { marketplaces, marketplaceLoadErrors } = await client.call(
    'plugin/list',
    { cwds: [cwd], forceRefetch: refresh },
    20000,
  )
  const items = new Map<string, { view: CodexPlugin; params: object; id: string }>()
  let partial = !!marketplaceLoadErrors?.length
  for (const m of marketplaces) {
    if (!label(m.name) || (m.path !== null && (typeof m.path !== 'string' || !isAbsolute(m.path)))) continue
    const location = m.path ? { marketplacePath: m.path } : { remoteMarketplaceName: m.name }
    for (const p of m.plugins) {
      if (!label(p.id) || !label(p.name)) continue
      if (items.size >= 2000) {
        partial = true
        break
      }
      const params = { ...location, pluginName: p.name }
      const key = digest(scope, params, m.name, p.id, p.remotePluginId, p.source, p.version, p.localVersion)
      const view: CodexPlugin = {
        key,
        id: label(p.id),
        name: label(p.interface?.displayName) || label(p.name),
        marketplace: label(m.name),
        version: label(p.version || p.localVersion),
        summary: label(p.interface?.shortDescription, 300),
        installed: p.installed === true,
        enabled: p.enabled === true,
        available: allowed(p),
      }
      items.set(key, { view, params, id: p.id })
    }
  }
  return { items, partial }
}
async function detail(client: CodexRpc, cwd: string, scope: string, key: string, installed = false) {
  const item = (await marketplace(client, cwd, scope)).items.get(key)
  if (!item || !(installed ? item.view.installed && item.view.enabled : item.view.available))
    throw Error('PLUGIN_PREVIEW_EXPIRED')
  const { plugin: p } = await client.call('plugin/read', item.params, 20000)
  const s = p.summary
  if (s.id !== item.id || !(installed ? s.installed && s.enabled && s.availability === 'AVAILABLE' : allowed(s)))
    throw Error('PLUGIN_PREVIEW_EXPIRED')
  const kind: Record<string, string> = { local: '本地', git: 'Git', npm: 'npm', remote: '远程' }
  const preview: CodexPluginPreview = {
    plugin: item.view,
    confirmation: randomUUID(),
    source: [kind[s.source?.type], label(s.id), label(s.interface?.developerName)].filter(Boolean).join(' · '),
    description: label(p.description || s.interface?.longDescription || item.view.summary, 1400),
    skills: p.skills.map((x: Row) => label(x.name)),
    hooks: p.hooks.map((x: Row) => label(x.eventName)),
    servers: p.mcpServers.map((x: string) => label(x)),
    apps: [...p.apps, ...(p.appTemplates ?? [])].map((x: Row) => label(x.name)),
    tasks: p.scheduledTasks?.length ?? 0,
  }
  // Compare the private source and declared components too. Plugin paths and links stay in this process.
  const stamp = digest(
    key,
    s.source,
    s.version,
    s.localVersion,
    s.authPolicy,
    s.mustShowInstallationInterstitial,
    { ...preview, confirmation: null },
    p.apps,
    p.appTemplates,
    p.hooks,
    p.scheduledTasks,
  )
  const appKeys = new Set<string>(p.apps.filter((a: Row) => label(a.id)).map((a: Row) => digest(scope, a.id)))
  for (const template of p.appTemplates ?? []) {
    if (template.reason || !Array.isArray(template.materializedAppIds)) continue
    for (const id of template.materializedAppIds) if (label(id)) appKeys.add(digest(scope, id))
  }
  return { preview, stamp, item, appKeys }
}

// Capabilities belong to one conversation and configuration. Never accept a path,
// plugin spec, installation URL or arbitrary app-server method from a window.
export class Extensions {
  private nonce = randomUUID()
  private grant?: { key: string; token: string; stamp: string; expires: number } | undefined
  private links = new Map<string, { url: string; expires: number; scope: string }>()
  private pending = new Map<string, Row>()
  private related = new Set<string>()
  constructor(
    private state: Saved,
    private inspect: Inspect,
    private open = openBrowser,
  ) {}
  get hasGrant() {
    return !!this.grant && this.grant.expires > Date.now()
  }
  reset() {
    this.nonce = randomUUID()
    this.grant = undefined
    this.links.clear()
    this.pending.clear()
    this.related.clear()
  }
  scope() {
    if (this.state.settings?.permissions === 'read-only') throw Error('FORBIDDEN')
    return digest(this.nonce, this.state.path, this.state.identity, this.state.revision)
  }
  async plugins(refresh: boolean): Promise<CodexMarketplace> {
    const scope = this.scope()
    this.grant = undefined
    return this.inspect(async (client) => {
      const { items, partial } = await marketplace(client, this.state.path, scope, refresh)
      return { plugins: Array.from(items.values(), (x) => x.view), partial }
    })
  }
  async installedPlugin(key: string) {
    const scope = this.scope()
    return this.inspect(async (client) => {
      const { preview, appKeys } = await detail(client, this.state.path, scope, key, true)
      this.related = appKeys
      return preview
    })
  }
  async preview(key: unknown) {
    const scope = this.scope()
    this.grant = undefined
    if (typeof key !== 'string') throw Error('INVALID_MESSAGE')
    return this.inspect(async (client) => {
      const { preview, stamp, appKeys } = await detail(client, this.state.path, scope, key)
      this.related = appKeys
      this.grant = { key, token: preview.confirmation, stamp, expires: Date.now() + 300000 }
      return preview
    })
  }
  async install(token: unknown, active?: CodexRpc): Promise<CodexInstall> {
    const scope = this.scope()
    const grant = this.grant
    if (!grant || token !== grant.token || grant.expires < Date.now()) throw Error('PLUGIN_PREVIEW_EXPIRED')
    this.grant = undefined
    return this.inspect(async (client) => {
      const { item, stamp } = await detail(client, this.state.path, scope, grant.key)
      if (stamp !== grant.stamp || grant.expires < Date.now()) throw Error('PLUGIN_PREVIEW_EXPIRED')
      // An install on the active server invalidates its plugin cache before
      // the next model request. A separate server alone leaves this turn stale.
      const result = await (active ?? client)
        .call('plugin/install', { ...item.params, installAttemptId: randomUUID() }, 42000)
        .catch(() => {
          throw Error('CODEX_INSTALL')
        })
      const apps: CodexApp[] = []
      const required: Row[] = Array.isArray(result?.appsNeedingAuth) ? result.appsNeedingAuth : []
      await fillLinks(client, required)
      for (const a of required) {
        if (!label(a.id)) continue
        this.pending.set(a.id, a)
        apps.push(this.app(a, scope))
      }
      let enabled: boolean | null = null
      try {
        const { marketplaces } = await client.call('plugin/installed', { cwds: [this.state.path] }, 10000)
        const match = marketplaces.flatMap((m: Row) => m.plugins).find((p: Row) => p.id === item.id && p.installed)
        if (typeof match?.enabled === 'boolean') enabled = match.enabled
      } catch {
        /* Installation completed. Verification can be retried independently. */
      }
      return { apps, enabled }
    })
  }
  private app(a: Row, scope: string, runtime?: Row): CodexApp {
    const key = digest(scope, a.id)
    const url = appLink(a.installUrl)
    const state =
      a.isEnabled === false || runtime?.enabled === false
        ? 'disabled'
        : runtime?.callable === true
          ? 'connected'
          : url
            ? 'connect'
            : a.isAccessible === false
              ? 'unavailable'
              : 'unknown'
    this.links.delete(key)
    if (url && state === 'connect') this.links.set(key, { url: url.href, scope, expires: Date.now() + 600000 })
    return {
      key,
      name: label(a.name || runtime?.runtimeName || a.id),
      origin: state === 'connect' ? url!.origin : '',
      state,
    }
  }
  async apps(): Promise<CodexConnections> {
    const scope = this.scope()
    return this.inspect(async (client) => {
      const [list, installed] = await Promise.all([
        pages(client, 'app/list', { forceRefetch: true }).catch(() => null),
        client
          .call('app/installed', { forceRefresh: true }, 20000)
          .then((x) => x.apps as Row[])
          .catch(() => null),
      ])
      if (!list && !installed && !this.pending.size) throw Error('CODEX_APPS')
      const runtime = new Map(installed?.map((a) => [a.id, a]))
      const rows = new Map(this.pending)
      for (const a of list ?? [])
        if (label(a.id)) rows.set(a.id, { ...a, installUrl: a.installUrl ?? this.pending.get(a.id)?.installUrl })
      for (const a of runtime.values()) if (!rows.has(a.id)) rows.set(a.id, { id: a.id, name: a.runtimeName })
      await fillLinks(
        client,
        Array.from(rows.values()).filter((a) => a.isEnabled !== false && !runtime.get(a.id)?.callable),
      )
      this.links.clear()
      const apps = Array.from(rows.values(), (a) => this.app(a, scope, runtime.get(a.id)))
      return { apps, partial: !list || !installed }
    })
  }
  async pluginApps(required: CodexApp[]) {
    const keys = new Set([...this.related, ...required.map((a) => a.key)])
    if (!keys.size) return []
    const { apps } = await this.apps()
    return apps.filter((a) => keys.has(a.key))
  }
  async connect(key: unknown) {
    const scope = this.scope()
    const link = typeof key === 'string' ? this.links.get(key) : undefined
    if (!link || link.scope !== scope || link.expires < Date.now()) throw Error('CODEX_LINK')
    await this.open(link.url).catch(() => {
      throw Error('CODEX_LINK')
    })
  }
}
