import { DependencyResolver } from '../modules/plugins/internal/dependencies.js'
import type {
  LocalPluginPreview,
  RegistryAction,
  RegistryPanel,
  RegistryRelease,
  RegistryResult,
} from '@aria/contracts'
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { protect, unprotect } from '../platform/sealed.js'
import { fingerprint } from '../platform/hash.js'
import { type Artifact, type SignedCatalog, maxBytes, verifyCatalog, validateArtifact } from './format.js'
import { parseCodex } from './codex.js'
import type { InstalledPlugin } from '../modules/plugins/internal/manifest.js'

type Source = { origin: string; publicKey: string; checkedAt: string; data: SignedCatalog }
type Installation = { source: Source; digest: string; artifact: Artifact }
type LocalInstallation = { digest: string; installedAt: string; package: ReturnType<typeof protect> }
type State = {
  local?: LocalInstallation[]
  withdrawn?: Record<string, string>
  source: Source | null
  installed: Installation[]
  active: Record<string, string[]>
  activations?: Record<string, string>
  seen: Record<string, { revision: number; digest: string }>
}
const localOrigin = 'local'
type Cache = { release: RegistryRelease; plugin: InstalledPlugin; origin: string; registry: string }
async function download(origin: string, path: string) {
  const res = await fetch(origin + '/v1/' + path, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(15000),
  }).catch(() => {
    throw Error('REGISTRY_OFFLINE')
  })
  if (!res.ok || !res.body) throw Error('REGISTRY_OFFLINE')
  const chunks = []
  let bytes = 0
  for await (const chunk of res.body) {
    if ((bytes += chunk.byteLength) > maxBytes) throw Error('INVALID_PACKAGE')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
function loadEntry(source: Source, digest: string) {
  const entry = verifyCatalog(source.data, source.publicKey).releases.find((r) => r.digest === digest)
  if (!entry || entry.withdrawn) throw Error('RELEASE_UNAVAILABLE')
  return entry
}
async function validate(source: Source, digest: string, artifact: Artifact) {
  const release = loadEntry(source, digest)
  const result = await validateArtifact(release.kind, artifact)
  if (
    result.meta.digest !== digest ||
    result.meta.bytes !== release.bytes ||
    result.meta.id !== release.id ||
    result.meta.version !== release.version
  )
    throw Error('INVALID_PACKAGE')
  return { ...result, release }
}

// Only explicit management operations access the network. The runtime gets
// a synchronous, read-only view of already checked local versions.
export class Library {
  private state: State = { source: null, installed: [], active: {}, seen: {} }
  private activated = new WeakMap<InstalledPlugin, Map<string, InstalledPlugin>>()
  private plugins = new Map<string, Cache>()
  private busy = false
  private damaged = false
  constructor(
    private directory: string,
    private allowedOrigins?: readonly string[],
    private localKey?: Buffer,
    private platform: 'desktop' | 'web' = 'web',
    private shell?: (assistant: string) => InstalledPlugin[],
  ) {}
  private file() {
    return join(this.directory, 'library.json')
  }
  private origin(raw: string) {
    const url = typeof raw === 'string' && URL.parse(raw)
    if (
      !url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) ||
      (this.allowedOrigins && !this.allowedOrigins.includes(url.origin))
    )
      throw Error('REGISTRY_ORIGIN')
    return url.origin
  }
  async load() {
    try {
      await this.restore()
      this.damaged = false
    } catch {
      // Leave the original file untouched for recovery. Built-in skills stay available.
      this.damaged = true
      this.plugins.clear()
      this.state = { source: null, installed: [], active: {}, seen: {} }
    }
  }
  private async restore() {
    let state: State
    try {
      state = JSON.parse(await readFile(this.file(), 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    if (state.source) verifyCatalog(state.source.data, state.source.publicKey)
    if (!state.seen || !state.active || Object.values(state.active).some((a) => !Array.isArray(a)))
      throw Error('INVALID_PACKAGE')
    const plugins = new Map<string, Cache>()
    for (const { source, digest, artifact } of state.installed) {
      const { release, plugin } = await validate(source, digest, artifact)
      if (!plugin) throw Error('INVALID_PACKAGE')
      plugins.set(digest, { release, plugin, origin: source.origin, registry: source.data.catalog.registry })
    }
    const incompatible = new Set<string>()
    for (const item of state.local ?? []) {
      if (!this.localKey || plugins.has(item.digest)) throw Error('INVALID_PACKAGE')
      const raw = unprotect(this.localKey, item.digest + ':' + item.installedAt, item.package)
      // Authenticated packages from a removed contract must never execute or disable unrelated skills.
      let entry: Cache
      try {
        entry = await this.localEntry(raw, item.installedAt)
      } catch (error) {
        if (
          this.platform !== 'desktop' ||
          !(error instanceof Error) ||
          error.message !== 'INVALID_LOCAL_PLUGIN' ||
          fingerprint(JSON.parse(raw)) !== item.digest
        )
          throw error
        incompatible.add(item.digest)
        continue
      }
      if (entry.release.digest !== item.digest) throw Error('INVALID_PACKAGE')
      this.checkLocal(entry, plugins)
      plugins.set(item.digest, entry)
    }
    for (const [id, items] of Object.entries(state.active)) {
      state.active[id] = items.filter((d) => !incompatible.has(d))
      if (state.active[id]!.some((d) => !plugins.has(d))) throw Error('INVALID_PACKAGE')
    }
    this.plugins = plugins
    this.state = state
  }
  private async persist(next: State) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const tmp = this.file() + '.' + randomUUID()
    try {
      await writeFile(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      await rename(tmp, this.file())
      this.state = next
    } finally {
      await rm(tmp, { force: true })
    }
  }
  private resolver(assistant: string) {
    const active = new Set(this.state.active[assistant] ?? [])
    const local =
      this.platform === 'desktop' && !this.skills(assistant).some((p) => p.id === 'shell')
        ? (this.shell?.(assistant) ?? [])
        : []
    return new DependencyResolver([
      ...local.map((plugin) => ({ plugin, active: true })),
      ...[...this.plugins].map(([digest, { plugin }]) => ({
        plugin,
        active: active.has(digest) && !this.state.withdrawn?.[digest],
      })),
    ])
  }
  panel(assistant: string): RegistryPanel {
    const resolver = this.resolver(assistant)
    const s = this.state.source
    const releases = s?.data.catalog.releases ?? []
    return {
      damaged: this.damaged,
      incompatibleLocal: this.state.local?.filter((item) => !this.plugins.has(item.digest)).length ?? 0,
      source: s
        ? { origin: s.origin, publicKey: s.publicKey, revision: s.data.catalog.revision, checkedAt: s.checkedAt }
        : null,
      releases,
      installed: [...this.plugins.values()].map(({ release, origin, registry, plugin }) => ({
        ...release,
        ...(plugin.exports ? { diagnostics: resolver.inspect(plugin) } : {}),
        ...(plugin.skills[0]?.codex ? { codex: structuredClone(plugin.skills[0].codex) } : {}),
        origin,
        ...(registry === localOrigin
          ? {
              local: true as const,
              tools: [...new Set([...plugin.skills.flatMap((s) => s.toolIds), ...plugin.tools.map((t) => t.id)])],
            }
          : {}),
        ...(this.state.withdrawn?.[release.digest] ? { withdrawn: this.state.withdrawn[release.digest] } : {}),
        active: this.state.active[assistant]?.includes(release.digest) ?? false,
      })),
    }
  }
  skills = (assistant: string, version?: string) => {
    const active = this.state.active[assistant] ?? []
    return active.flatMap((digest) => {
      const current = this.plugins.get(digest)
      if (!current || this.state.withdrawn?.[digest]) return []
      if (current.plugin.exports) {
        if (version && version !== current.plugin.version) return []
        const activation = this.state.activations?.[assistant + ':' + current.plugin.id] ?? digest
        const cache = this.activated.get(current.plugin) ?? new Map<string, InstalledPlugin>()
        this.activated.set(current.plugin, cache)
        const prior = cache.get(assistant)
        if (prior?.activation === activation) return [prior]
        const snapshot = { ...current.plugin, activation }
        cache.set(assistant, snapshot)
        return [snapshot]
      }
      if (!version || current.plugin.version === version) return [current.plugin]
      const previous = [...this.plugins.values()].find(
        (p) => p.registry === current.registry && p.plugin.id === current.plugin.id && p.plugin.version === version,
      )
      return previous && !this.state.withdrawn?.[previous.release.digest] ? [previous.plugin] : []
    })
  }
  private async localEntry(raw: string, installedAt: string): Promise<Cache> {
    if (!this.localKey) throw Error('FORBIDDEN')
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxBytes) throw Error('PLUGIN_TOO_LARGE')
    try {
      const input = JSON.parse(raw)
      const { meta, plugin } =
        input?.kind === 'codex-skill' ? parseCodex(input, this.platform) : await validateArtifact('plugin', input, true)
      if (!plugin || (plugin.exports && this.platform !== 'desktop')) throw Error()
      return {
        plugin,
        registry: localOrigin,
        origin: plugin.skills[0]?.codex ? 'Codex 技能' : '本机安装',
        release: { ...meta, kind: 'plugin', publishedAt: installedAt },
      }
    } catch (e) {
      if (e instanceof Error && e.message === 'INVALID_CODEX_SKILL') throw e
      throw Error('INVALID_LOCAL_PLUGIN')
    }
  }
  private checkLocal(entry: Cache, plugins = this.plugins) {
    for (const other of plugins.values()) {
      if (other.plugin.id !== entry.plugin.id) continue
      if (other.registry !== localOrigin) throw Error('IMMUTABLE_VERSION')
      if (other.plugin.digest === entry.plugin.digest) throw Error('PLUGIN_ALREADY_INSTALLED')
      if (other.plugin.version === entry.plugin.version) throw Error('IMMUTABLE_VERSION')
    }
  }
  async previewLocal(raw: string, assistant = 'main'): Promise<LocalPluginPreview> {
    if (this.damaged) throw Error('INVALID_PACKAGE')
    const entry = await this.localEntry(raw, new Date().toISOString())
    this.checkLocal(entry)
    const { id, version, name, bytes, digest } = entry.release
    return {
      id,
      version,
      name,
      bytes,
      digest,
      ...(entry.plugin.exports ? { diagnostics: this.resolver(assistant).inspect(entry.plugin) } : {}),
      ...(entry.plugin.skills[0]?.codex ? { codex: entry.plugin.skills[0].codex } : {}),
      tools: entry.plugin.tools.map((t) => {
        const implementation = t.implementation!
        if (implementation.kind === 'shell' || implementation.kind === 'extension') throw Error('INVALID_LOCAL_PLUGIN')
        return {
          id: t.id,
          description: t.description,
          implementation,
        }
      }),
      skills: entry.plugin.skills.map(({ id, name, description, instructions, keywords, toolIds }) => ({
        id,
        toolIds,
        name,
        description,
        instructions,
        keywords,
      })),
    }
  }
  // Web imports have a narrower schema than native packages, even when called without the UI.
  async previewCodex(input: import('@aria/contracts').CodexPackage) {
    if (input?.kind !== 'codex-skill') throw Error('INVALID_CODEX_SKILL')
    const raw = JSON.stringify(input)
    const preview = await this.previewLocal(raw)
    if (!preview.codex) throw Error('INVALID_CODEX_SKILL')
    return preview
  }
  async installCodex(assistant: string, input: import('@aria/contracts').CodexPackage, digest: string) {
    if (input?.kind !== 'codex-skill') throw Error('INVALID_CODEX_SKILL')
    return this.installLocal(assistant, JSON.stringify(input), digest)
  }
  async installLocal(assistant: string, raw: string, digest: string): Promise<RegistryPanel> {
    return this.installBatch(assistant, [{ raw, digest }], false)
  }
  async installBatch(
    assistant: string,
    items: { raw: string; digest: string }[],
    enable: boolean,
  ): Promise<RegistryPanel> {
    if (!items.length || items.length > 128 || typeof enable !== 'boolean') throw Error('INVALID_MESSAGE')
    if (!this.localKey || !['main', 'life'].includes(assistant)) throw Error('FORBIDDEN')
    if (this.damaged) throw Error('INVALID_PACKAGE')
    if (this.busy) throw Error('STALE_REVISION')
    this.busy = true
    try {
      const installedAt = new Date().toISOString()
      const staged = new Map(this.plugins)
      const ids = new Set<string>()
      const records = [...(this.state.local ?? [])]
      for (const { raw, digest } of items) {
        const entry = await this.localEntry(raw, installedAt)
        if ((enable || items.length > 1) && !entry.plugin.skills[0]?.codex) throw Error('INVALID_CODEX_SKILL')
        if (entry.release.digest !== digest) throw Error('STALE_REVISION')
        this.checkLocal(entry, staged)
        if (ids.has(entry.plugin.id)) throw Error('IMMUTABLE_VERSION')
        ids.add(entry.plugin.id)
        records.push({ digest, installedAt, package: protect(this.localKey, digest + ':' + installedAt, raw) })
        staged.set(digest, entry)
      }
      const active = { ...this.state.active }
      if (enable) {
        const others = (active[assistant] ?? []).filter((d) => !ids.has(this.plugins.get(d)!.plugin.id))
        active[assistant] = [...others, ...items.map((i) => i.digest)]
      }
      await this.persist({ ...this.state, local: records, active })
      this.plugins = staged
      return this.panel(assistant)
    } finally {
      this.busy = false
    }
  }
  private async fetchCatalog(raw: string, publicKey: string): Promise<Source> {
    const origin = this.origin(raw)
    const data: SignedCatalog = await download(origin, 'catalog')
    const catalog = verifyCatalog(data, publicKey)
    const previous = this.state.seen[catalog.registry]
    if (
      previous &&
      (catalog.revision < previous.revision ||
        (catalog.revision === previous.revision && previous.digest !== fingerprint(data)))
    )
      throw Error('REGISTRY_REPLAY')
    return { origin, publicKey, data, checkedAt: new Date().toISOString() }
  }
  async change(assistant: string, action: RegistryAction): Promise<RegistryResult> {
    if (!['main', 'life'].includes(assistant) || !action || typeof action !== 'object') throw Error('INVALID_MESSAGE')
    if (this.damaged) throw Error('INVALID_PACKAGE')
    if (this.busy) throw Error('STALE_REVISION')
    this.busy = true
    try {
      const next = { ...this.state }
      if (action.kind === 'disconnect') next.source = null
      else if (action.kind === 'connect' || action.kind === 'refresh' || action.kind === 'download') {
        const target = action.kind === 'connect' ? action : next.source
        if (!target) throw Error('REGISTRY_OFFLINE')
        const source = await this.fetchCatalog(target.origin, target.publicKey)
        next.source = source
        const { registry, revision } = source.data.catalog
        next.seen = { ...next.seen, [registry]: { revision, digest: fingerprint(source.data) } }
        const withdrawn = { ...next.withdrawn }
        for (const entry of source.data.catalog.releases) {
          if (entry.withdrawn && this.plugins.get(entry.digest)?.registry === registry)
            withdrawn[entry.digest] = entry.withdrawn
        }
        next.withdrawn = withdrawn
        next.active = Object.fromEntries(
          Object.entries(next.active).map(([id, items]) => [id, items.filter((d) => !withdrawn[d])]),
        )
        await this.persist(next)
        if (action.kind === 'download') {
          const { digest } = action
          const entry = loadEntry(source, digest)
          const artifact: Artifact = await download(
            source.origin,
            ['packages', entry.kind, entry.id, entry.version].join('/'),
          )
          const { plugin, template, release } = await validate(source, digest, artifact)
          if (template) return { panel: this.panel(assistant), template }
          if (!plugin) throw Error('INVALID_PACKAGE')
          if (this.plugins.get(digest)?.registry === localOrigin) throw Error('IMMUTABLE_VERSION')
          if (!this.plugins.has(digest)) {
            for (const p of this.plugins.values()) {
              if (p.plugin.id === plugin.id && (p.registry !== registry || p.plugin.version === plugin.version))
                throw Error('IMMUTABLE_VERSION')
            }
            await this.persist({ ...next, installed: [...next.installed, { source, digest, artifact }] })
            this.plugins.set(digest, { release, plugin, origin: source.origin, registry })
          }
        }
        return { panel: this.panel(assistant) }
      } else if (action.kind === 'enable' || action.kind === 'disable') {
        const item = this.plugins.get(action.digest)
        if (!item || next.withdrawn?.[action.digest]) throw Error('RELEASE_UNAVAILABLE')
        const current = next.active[assistant] ?? []
        const other = current.filter((d) => this.plugins.get(d)?.plugin.id !== item.plugin.id)
        if (action.kind === 'enable') other.push(action.digest)
        else if (!current.includes(action.digest)) throw Error('STALE_REVISION')
        next.active = { ...next.active, [assistant]: other }
        // Revoking and re-enabling even the same release invalidates pending approvals.
        if (item.plugin.exports)
          next.activations = { ...next.activations, [assistant + ':' + item.plugin.id]: randomUUID() }
      } else throw Error('INVALID_MESSAGE')
      await this.persist(next)
      return { panel: this.panel(assistant) }
    } finally {
      this.busy = false
    }
  }
}

// Only immutable snapshots may be confirmed. A different batch replaces the previous preview.
export class ImportPreviews {
  private pending = new Map<
    string,
    { batch?: string; session: string; expires: number; bytes: number; items: Map<string, string> }
  >()
  clear() {
    this.pending.clear()
  }
  add(assistant: string, session: string, preview: LocalPluginPreview, raw: string, batch?: unknown) {
    if (batch !== undefined && (!preview.codex || typeof batch !== 'string' || !/^[a-f0-9-]{36}$/.test(batch)))
      throw Error('INVALID_MESSAGE')
    let group = this.pending.get(assistant)
    if (!group || !batch || group.batch !== batch || group.session !== session || group.expires <= Date.now()) {
      group = { ...(batch ? { batch } : {}), session, expires: Date.now() + 600000, bytes: 0, items: new Map() }
      this.pending.set(assistant, group)
    }
    if (group.items.has(preview.digest)) return
    const bytes = Buffer.byteLength(raw)
    if (group.items.size >= 128 || group.bytes + bytes > 16 * 1024 * 1024) throw Error('PLUGIN_TOO_LARGE')
    group.bytes += bytes
    group.items.set(preview.digest, raw)
  }
  take(assistant: string, session: string, body: Record<string, unknown>) {
    const group = this.pending.get(assistant)
    if (!group || group.expires <= Date.now() || session !== group.session || body?.batch !== group.batch)
      throw Error('PLUGIN_PREVIEW_EXPIRED')
    const digests = group.batch ? body.digests : [body.digest]
    if (
      !Array.isArray(digests) ||
      digests.length > 128 ||
      (!digests.length && body.confirm !== false) ||
      new Set(digests).size !== digests.length ||
      digests.some((d) => typeof d !== 'string' || !group.items.has(d))
    )
      throw Error('PLUGIN_PREVIEW_EXPIRED')
    const allowed = group.batch ? ['batch', 'digests', 'confirm', 'enable'] : ['digest', 'confirm', 'enable']
    if (
      typeof body.confirm !== 'boolean' ||
      (body.enable !== undefined && typeof body.enable !== 'boolean') ||
      Object.keys(body).some((k) => !allowed.includes(k))
    )
      throw Error('INVALID_MESSAGE')
    this.pending.delete(assistant)
    return body.confirm
      ? { items: digests.map((digest) => ({ digest, raw: group.items.get(digest)! })), enable: body.enable === true }
      : undefined
  }
}
