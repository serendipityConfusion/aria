import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentModel,
  AgentServerStatus,
  AgentSkill,
  CodexMode,
  CodexModels,
  CodexModelDisplay,
  CodexNative,
  CodexResources,
  CodexSettings,
} from '@aria/contracts'
import { isolatedFeatures, type CodexRpc, type Frame, type NativeCodex } from './rpc.js'
import { codexGatewayEfforts, codexRequestEffort, effortsFor } from '@aria/contracts/reasoning'

export type TextSkills = () => Promise<
  { id: string; name: string; version: string; description: string; instructions: string }[]
>
async function ariaSkills(load: TextSkills) {
  const skills = new Map<string, { view: AgentSkill; instructions: string }>()
  for (const s of await load()) {
    const id = createHash('sha256')
      .update(JSON.stringify(['aria', s.id, s.version, s.instructions]))
      .digest('hex')
    skills.set(id, {
      view: { id, name: s.id, scope: 'Aria', description: label(s.name + ' · ' + s.description, 420) },
      instructions: s.instructions,
    })
  }
  return skills
}
type Row = Frame['params']
const label = (s: unknown, max = 120) => (typeof s === 'string' ? s.slice(0, max) : '')
const identifier = (s: unknown): s is string => typeof s === 'string' && /^[\w.:/@+-]{1,160}$/.test(s)
const effort = (s: unknown) => (typeof s === 'string' && /^[a-z]{1,24}$/.test(s) ? s : '')

// model/list exposes the Ultra preset but omits its per-model reasoning level.
// --bundled is offline. Only retain the effort mapping, never the raw model prompts.
type ModelEfforts = Map<string, { defaultEffort: string; ultraEffort: string }>
const bundled = new WeakMap<NativeCodex, Promise<ModelEfforts>>()
export function bundledEfforts(native: NativeCodex) {
  const cached = bundled.get(native)
  if (cached) return cached
  const result = promisify(execFile)(native.binary, ['debug', 'models', '--bundled'], {
    cwd: native.home,
    env: {
      HOME: native.home,
      CODEX_HOME: native.codexHome,
      PATH: [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    },
    timeout: 2000,
    maxBuffer: 8 * 1024 * 1024,
  })
    .then(({ stdout }) => {
      const levels: ModelEfforts = new Map()
      for (const model of JSON.parse(stdout).models) {
        if (!identifier(model?.slug) || !Array.isArray(model.supported_reasoning_levels)) continue
        const supported = model.supported_reasoning_levels.map((x: Row) => effort(x?.effort))
        // In the absence of an override Codex chooses the highest ordinary level.
        const ultraEffort =
          effort(model.multi_agent_reasoning_effort) ||
          effortsFor('openai-responses')
            .reverse()
            .find((e) => supported.includes(e)) ||
          ''
        levels.set(model.slug, { defaultEffort: effort(model.default_reasoning_level), ultraEffort })
      }
      return levels
    })
    .catch((): ModelEfforts => new Map())
  bundled.set(native, result)
  return result
}

// Resolve the same preset and request level before and after thread/start.
// These display fields must never be sent back as conversation overrides.
export async function modelDisplay(native: NativeCodex, model: string, preset: string): Promise<CodexModelDisplay> {
  if (typeof model !== 'string') throw Error('CODEX_PROTOCOL')
  const levels = !preset || preset === 'ultra' ? (await bundledEfforts(native)).get(model) : undefined
  const effortPreset = preset || levels?.defaultEffort || ''
  return { model, effortPreset, effectiveEffort: codexRequestEffort(effortPreset, levels?.ultraEffort) }
}

export async function pages(client: CodexRpc, method: string, params: object, timeout = 20000) {
  const rows: Row[] = []
  const deadline = Date.now() + 60000
  let cursor: string | undefined
  do {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Error('CODEX_TIMEOUT')
    const page = await client.call(method, { ...params, limit: 100, cursor }, Math.min(remaining, timeout))
    if (!Array.isArray(page.data) || (page.nextCursor && (!page.data.length || page.nextCursor === cursor)))
      throw Error('CODEX_PROTOCOL')
    rows.push(...page.data)
    if (rows.length > 2000) throw Error('CODEX_PROTOCOL')
    cursor = page.nextCursor
  } while (cursor)
  return rows
}
async function models(client: CodexRpc) {
  const items = new Map<string, AgentModel>()
  let fallback = ''
  for (const m of await pages(client, 'model/list', { includeHidden: false })) {
    if (m.hidden || !identifier(m.model)) continue
    if (m.isDefault) fallback = m.model
    items.set(m.model, {
      id: m.model,
      label: label(m.displayName) || m.model,
      efforts: (m.supportedReasoningEfforts ?? []).map((o: Row) => effort(o.reasoningEffort)).filter(Boolean),
      defaultEffort: effort(m.defaultReasoningEffort),
    })
  }
  return { list: [...items.values()], fallback }
}
// Listing model choices before a first turn must not create a session, inspect skills or read the account.
export async function modelChoices(client: CodexRpc, native: NativeCodex, cwd: string): Promise<CodexModels> {
  const [{ config }, available] = await Promise.all([
    client.call('config/read', { cwd, includeLayers: false }),
    models(client),
  ])
  const defaultEffort = effort(config?.model_reasoning_effort)
  if (defaultEffort === 'ultra' || available.list.some((m) => m.efforts.includes('ultra'))) {
    const levels = await bundledEfforts(native)
    for (const model of available.list) {
      const level = levels.get(model.id)?.ultraEffort
      if (level) model.ultraEffort = level
    }
  }
  const provider = label(config?.model_provider) || 'openai'
  const wire = config?.model_providers?.[provider]?.wire_api
  // Never expose the provider settings (headers, credentials or environment).
  const wireApi = wire === 'responses' ? 'openai-responses' : wire === 'chat' ? 'openai' : undefined
  return {
    provider,
    ...(wireApi && { wireApi }),
    defaultModel: label(config?.model) || available.fallback || '',
    defaultEffort,
    models: available.list,
  }
}
async function nativeSkills(client: CodexRpc, cwd: string) {
  const result = await client.call('skills/list', { cwds: [cwd], forceReload: true })
  const row = result.data.find((x: Row) => x.cwd === cwd)
  if (!row) throw Error('CODEX_PROTOCOL')
  const skills = new Map<string, { view: AgentSkill; path: string }>()
  for (const s of row.skills) {
    if (s.enabled !== true || !identifier(s.name) || typeof s.path !== 'string' || !isAbsolute(s.path)) continue
    const id = createHash('sha256')
      .update(JSON.stringify([cwd, s.name, s.path]))
      .digest('hex')
    const view = {
      id,
      name: s.name,
      scope: label(s.pluginId || s.scope),
      description: label(s.shortDescription || s.description, 420),
    }
    skills.set(id, { view, path: s.path })
  }
  return { skills, errors: row.errors?.length ?? 0 }
}
export async function skillInputs(client: CodexRpc, cwd: string, ids: string[], load: TextSkills) {
  const aria = await ariaSkills(load)
  const native = ids.some((id) => !aria.has(id)) ? await nativeSkills(client, cwd) : null
  return ids.map((id) => {
    const local = aria.get(id)
    if (local) return { type: 'aria' as const, name: local.view.name, instructions: local.instructions }
    const skill = native?.skills.get(id)
    if (!skill) throw Error('CODEX_SKILL_CHANGED')
    return { type: 'skill' as const, name: skill.view.name, path: skill.path }
  })
}
export async function catalog(client: CodexRpc, cwd: string, load: TextSkills): Promise<CodexResources> {
  const warnings: string[] = []
  const [config, auth, available, found] = await Promise.all([
    client
      .call('config/read', { cwd, includeLayers: false })
      .then((x) => x.config)
      .catch(() => null),
    client.call('account/read', { refreshToken: false }).catch(() => null),
    models(client).catch(() => null),
    nativeSkills(client, cwd).catch(() => null),
  ])
  if (!config) warnings.push('无法读取项目配置')
  if (!auth) warnings.push('无法读取账号状态')
  if (!available) warnings.push('模型列表暂不可用')
  if (!found || found.errors) warnings.push('部分技能加载失败')
  const account = auth?.account
  const servers = Object.keys(config?.mcp_servers ?? {})
    .filter(identifier)
    .map((name) => ({
      name,
      enabled: config.mcp_servers[name]?.enabled !== false,
    }))
  return {
    account: auth
      ? {
          type: label(account?.type) || (auth.requiresOpenaiAuth === false ? 'provider' : 'signedOut'),
          email: label(account?.email, 254),
          plan: label(account?.planType),
        }
      : null,
    provider: label(config?.model_provider) || 'openai',
    defaultModel: label(config?.model) || available?.fallback || '',
    defaultEffort: effort(config?.model_reasoning_effort),
    models: available?.list ?? [],
    skills: [
      ...Array.from((await ariaSkills(load)).values(), (x) => x.view),
      ...(found ? Array.from(found.skills.values(), (x) => x.view) : []),
    ],
    servers,
    warnings,
  }
}
// Never expose hook commands, plugin paths, credentials or raw CLI configuration.
// Read this inventory only when the native tab is opened. Older CLIs can omit methods.
export async function nativeCatalog(client: CodexRpc, cwd: string): Promise<CodexNative> {
  const result: CodexNative = { features: [], plugins: [], apps: [], hooks: [], warnings: [] }
  const inspect = async (name: string, read: () => Promise<void>) => {
    try {
      await read()
    } catch {
      result.warnings.push(name + '暂不可用')
    }
  }
  await Promise.all([
    inspect('功能列表', async () => {
      const rows = await pages(client, 'experimentalFeature/list', {}, 6000)
      result.features = rows
        .filter((x) => identifier(x.name) && x.stage !== 'removed')
        .map((x) => ({ name: x.name, enabled: x.enabled === true }))
    }),
    inspect('插件列表', async () => {
      const { marketplaces, marketplaceLoadErrors } = await client.call('plugin/installed', { cwds: [cwd] }, 6000)
      result.plugins = marketplaces
        .flatMap((m: Row) =>
          m.plugins
            .filter((p: Row) => p.installed)
            .map((p: Row) => ({ name: label(p.id || p.name), enabled: p.enabled === true })),
        )
        .slice(0, 500)
      if (marketplaceLoadErrors?.length) result.warnings.push('部分插件来源无法读取')
    }),
    inspect('应用列表', async () => {
      const { apps } = await client.call('app/installed', { forceRefresh: false }, 6000)
      result.apps = apps.slice(0, 500).map((a: Row) => ({
        name: label(a.runtimeName || a.id),
        enabled: a.enabled === true,
        callable: a.callable === true,
      }))
    }),
    inspect('Hooks', async () => {
      const { data } = await client.call('hooks/list', { cwds: [cwd] }, 6000)
      const row = data.find((x: Row) => x.cwd === cwd)
      if (row?.errors?.length || row?.warnings?.length) result.warnings.push('部分 Hooks 配置异常')
      result.hooks = (row?.hooks ?? []).slice(0, 500).map((x: Row) => ({
        event: label(x.eventName),
        type: label(x.handlerType),
        enabled: x.enabled === true,
        trust: label(x.trustStatus),
        plugin: label(x.pluginId),
      }))
    }),
  ])
  return result
}
export function validateSettings(value: unknown, resources: CodexResources, previous?: CodexSettings): CodexSettings {
  const { model, effort, disabled, permissions } = (value ?? {}) as CodexSettings
  const requested = (value as CodexSettings | null)?.gateway
  const gateway = requested && resources.gateways?.find((g) => g.id === requested.id)
  if (requested !== undefined && (!gateway || model !== gateway.model)) throw Error('CODEX_GATEWAY_CHANGED')
  const native = resources.models.find((m) => m.id === (model || resources.defaultModel))
  const choice = gateway ? { efforts: codexGatewayEfforts(native?.efforts) } : native
  if (
    (permissions !== undefined && permissions !== 'read-only' && permissions !== 'on-request') ||
    typeof model !== 'string' ||
    (model && !choice && model !== previous?.model) ||
    typeof effort !== 'string' ||
    (effort && !choice?.efforts.includes(effort) && !(model === previous?.model && effort === previous?.effort)) ||
    !Array.isArray(disabled) ||
    disabled.length > 500 ||
    new Set(disabled).size !== disabled.length ||
    disabled.some(
      (name) => !resources.servers.some((s) => s.name === name && s.enabled) && !previous?.disabled.includes(name),
    )
  )
    throw Error('CODEX_SETTINGS')
  return { model, effort, disabled, ...(gateway && { gateway }), ...(permissions && { permissions }) }
}
export function threadOptions(cwd: string, settings?: CodexSettings) {
  return {
    cwd,
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    model: settings?.model || undefined,
    config: {
      sandbox_workspace_write: { writable_roots: [], network_access: false },
      ...(settings?.effort && { model_reasoning_effort: settings.effort }),
      ...(settings?.disabled.length && {
        mcp_servers: Object.fromEntries(settings.disabled.map((name) => [name, { enabled: false }])),
      }),
    },
  }
}
// The selected mode is a host policy. No sandbox, command or instruction text comes from the renderer.
export async function modeOptions(client: CodexRpc, cwd: string, mode: CodexMode, settings?: CodexSettings) {
  const common = {
    ...threadOptions(cwd, settings),
    ...(client.relay && { modelProvider: client.relay.provider }),
  }
  if (mode === 'execute') return common
  // Default to approval for untrusted commands and patches. Permissions are
  // selected per conversation and never derived from the user's message.
  if (mode === 'auto' && settings?.permissions !== 'read-only')
    return { ...common, approvalPolicy: settings?.permissions ?? 'untrusted' }
  const { config } = await client.call('config/read', { cwd, includeLayers: false })
  const servers = Object.keys(config.mcp_servers ?? {})
  return {
    ...common,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    ...(mode === 'chat' && { environments: [] }),
    config: {
      ...common.config,
      features: Object.fromEntries(isolatedFeatures(mode).map((name) => [name, false])),
      web_search: 'disabled',
      mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
    },
  }
}
export async function serverInventory(client: CodexRpc, cwd: string, settings?: CodexSettings) {
  if (settings?.permissions === 'read-only') throw Error('FORBIDDEN')
  // A temporary thread applies the same overrides without touching the saved conversation.
  const info = await client.call('thread/start', {
    ...(await modeOptions(client, cwd, 'auto', settings)),
    ephemeral: true,
  })
  if (!info.thread?.id || info.cwd !== cwd) throw Error('CODEX_POLICY')
  const rows = await pages(client, 'mcpServerStatus/list', { threadId: info.thread.id, detail: 'toolsAndAuthOnly' })
  return { threadId: info.thread.id as string, rows }
}
export function browserUrl(value: unknown) {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    if (url.username || url.password) return
    if (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
      return url
  } catch {
    /* Unsupported URL. */
  }
}

export function oauthTarget(r: Row, scope: string) {
  if (r.authStatus !== 'notLoggedIn' || r.runtimeStatus === 'disabled' || !identifier(r.name)) return
  const origin = browserUrl(r.httpOrigin)?.origin
  if (!origin) return
  const key = createHash('sha256')
    .update(JSON.stringify([scope, r.name, origin, r.httpUrl, r.environmentId, r.pluginId]))
    .digest('hex')
  return { key, origin }
}
export async function inspectServers(
  client: CodexRpc,
  scope: string,
  cwd: string,
  settings?: CodexSettings,
  pluginId?: string,
): Promise<AgentServerStatus[]> {
  const { rows } = await serverInventory(client, cwd, settings)
  return rows
    .filter((r) => identifier(r.name) && (!pluginId || r.pluginId === pluginId))
    .map((r) => {
      const tools = Object.keys(r.tools ?? {})
        .filter(identifier)
        .slice(0, 500)
      const oauth = oauthTarget(r, scope)
      return {
        name: r.name,
        tools,
        ...(oauth && rows.filter((x) => x.name === r.name).length === 1 && { oauth }),
        auth: label(r.authStatus),
        status:
          oauth || r.runtimeStatus === 'authenticationRequired'
            ? 'authenticationRequired'
            : r.toolsError
              ? 'failed'
              : tools.length && (!r.runtimeStatus || r.runtimeStatus === 'starting')
                ? 'connected'
                : label(r.runtimeStatus) || 'unknown',
      }
    })
}

// A resumed Codex thread remembers its last explicit model and effort. Resolve "default"
// against the current profile before resume, so clearing an override really clears it.
export async function effectiveSettings(client: CodexRpc, cwd: string, settings: CodexSettings) {
  const { config } = await client.call('config/read', { cwd, includeLayers: false })
  const configured = settings.model || config.model
  const directory =
    !configured || (!settings.effort && !config.model_reasoning_effort) ? await models(client).catch(() => null) : null
  const model = configured || directory?.fallback || ''
  const selected = directory?.list.find((m) => m.id === model)
  return {
    model,
    ...(settings.permissions && { permissions: settings.permissions }),
    effort: settings.effort || effort(config.model_reasoning_effort) || selected?.defaultEffort || '',
    disabled: settings.disabled.filter((name) => Object.hasOwn(config.mcp_servers ?? {}, name)),
  }
}
