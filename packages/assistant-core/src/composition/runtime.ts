import type { Scope } from '../platform/scope.js'
import { randomUUID } from 'node:crypto'
import { CalendarStore, calendarMigrations } from '../modules/tasks/internal/calendar.js'
import { CalendarService, calendarTool } from '../modules/tools/internal/calendar.js'
import type { CalendarTransport } from '../modules/devices/contract/index.js'
import type { UserActions } from '../modules/agent/contract/index.js'
import { Gateway, deviceMigrations } from '../modules/devices/internal/gateway.js'
import type { DeviceManagement } from '../modules/devices/contract/index.js'
import type { Database } from '../platform/db.js'
import { systemClock, randomIds } from '../platform/clock.js'
import { ProjectLog, type ProjectBridge } from '../platform/project.js'
import { migrate } from '../platform/migrate.js'
import { accessMigrations, localPolicy } from '../modules/access/internal/policy.js'
import { auditMigrations, Audit } from '../modules/audit/internal/audit.js'
import type { AuditReader } from '../modules/audit/contract/index.js'
import { readMigrations, Reads } from '../modules/tasks/internal/reads.js'
import { asksWritePreview, requestsFileWrite } from '../platform/file-write-request.js'
import { fileCapabilities } from '../modules/tools/internal/session-files.js'
import { ToolService } from '../modules/tools/internal/service.js'
import { builtinRegistry } from '../modules/tools/internal/builtins.js'
import type { PluginManagement } from '../modules/access/contract/index.js'
import type { RuntimeSettings, Principal, PluginPanel } from '@aria/contracts'
import { fingerprint } from '../platform/hash.js'
import { policyFor } from '../modules/tasks/internal/retry.js'
import { DEFAULT_CONTEXT_CONFIG, type ContextConfig } from '../modules/context/internal/context-manager.js'
import type { AgentCommands, AgentQueries } from '../modules/agent/contract/index.js'
import { Agent } from '../modules/agent/internal/agent.js'
import { agentMigrations } from '../modules/agent/internal/queue.js'
import { ConversationService } from '../modules/conversations/internal/conversation-log.js'
import { conversationsMigrations } from '../modules/conversations/internal/schema.js'
import { ContextService } from '../modules/context/internal/context-manager.js'
import { contextMigrations } from '../modules/context/internal/schema.js'
import { ModelRegistry, settingsMigrations } from '../modules/models/internal/settings.js'
import type { ContextManager } from '../modules/context/contract/index.js'
import type { LocalModels, ModelRequestLog, ModelProbe, ModelSettings } from '../modules/models/contract/index.js'
import { Models, modelMigrations } from '../modules/models/internal/models.js'
import type { Provider } from '../modules/models/internal/provider.js'
import { loadCatalog } from '../modules/plugins/internal/catalog.js'
import { TaskService } from '../modules/tasks/internal/task-manager.js'
import { tasksMigrations } from '../modules/tasks/internal/schema.js'

// Host-only. Never accept a directory source from a renderer or model request.
export type HandoffDirectory = {
  conversationId: string
  recipient?: string
  files: import('@aria/contracts').ConversationFiles
}

export const owner = { userId: 'owner', assistantId: 'main' } as const

export async function createRuntime(
  db: Database,
  provider: Provider,
  plugins: string,
  enabled = ['writing', 'clock'],
  options: {
    handoff?: import('../modules/agent/internal/agent.js').HandoffContext
    conversationPlugin?: import('../modules/plugins/contract/index.js').ConversationPlugin
    userId?: string
    installedSkills?: (
      assistant: string,
      version?: string,
    ) => import('../modules/plugins/internal/manifest.js').InstalledPlugin[]
    projectBridge?: ProjectBridge
    localDeviceKey?: string
    runPluginTool?: import('../modules/tools/contract/index.js').PluginRunner
    compactProvider?: Provider
    bindings?: string[]
    receiptKey?: Buffer
    toolPolicy?: unknown
    context?: ContextConfig
    calendarTransport?: CalendarTransport
    calendarNow?: () => number
    modelConfig?: { env: NodeJS.ProcessEnv; key: Buffer }
    weatherTransport?: typeof fetch
  } = {},
) {
  if (enabled.includes('calendar') && options.receiptKey?.length !== 32) throw Error('INVALID_RECEIPT_KEY')
  const owner = { userId: options.userId ?? 'owner', assistantId: 'main' }
  const { conversationPlugin } = options
  const manifest = conversationPlugin?.manifest
  // Hyphens are excluded by the skill manifest schema. Keep host plugins
  // outside the namespace available to installed skills and tools.
  if (manifest && (!options.localDeviceKey || !/^aria-[a-z]+$/.test(manifest.id))) throw Error('INVALID_PLUGIN_ID')
  const registry = builtinRegistry(options.weatherTransport, options.runPluginTool)
  const assistants = ['main', 'life']
  const catalog = await loadCatalog(
    plugins,
    owner,
    enabled,
    (decl, version) => !!registry.resolve(decl, version) || calendarTool(decl, version),
    assistants,
    async (principal) => (await access.preferences(principal)).disabled,
    options.installedSkills,
    !!options.runPluginTool,
  )
  await migrate(db, [
    ...conversationsMigrations,
    ...tasksMigrations,
    ...readMigrations,
    ...calendarMigrations,
    ...accessMigrations,
    ...auditMigrations,
    ...deviceMigrations,
    ...contextMigrations,
    ...modelMigrations,
    ...settingsMigrations,
    ...agentMigrations,
  ])
  const project =
    options.localDeviceKey && options.projectBridge && options.receiptKey
      ? new ProjectLog(db, options.receiptKey, options.projectBridge)
      : undefined
  await project?.init()
  const conversations = new ConversationService(db, systemClock)
  const tasks = new TaskService(db, systemClock, randomIds)
  const models = new Models(db, provider)
  const recorder = new Audit(db)
  const audit: AuditReader = { search: recorder.search.bind(recorder) }
  const reads = new Reads(db, systemClock, options.toolPolicy === undefined ? {} : options.toolPolicy)
  const compactProvider = options.compactProvider ?? provider
  const routes = new ModelRegistry(
    db,
    owner.userId,
    assistants,
    { security: recorder.security.bind(recorder), modelHistory: recorder.modelHistory.bind(recorder) },
    provider,
    compactProvider,
    options.modelConfig,
    !!options.localDeviceKey,
  )
  await routes.init()
  const route = (scope: Scope) => routes.forScope(scope)
  const profile = (scope: Scope) => {
    const { primary, recipient } = route(scope)
    return scope.conversationId.startsWith('codex:') && options.localDeviceKey
      ? { ...primary, profileId: 'codex', recipient: scope.conversationId }
      : { ...primary, recipient }
  }
  const bindings = options.bindings ?? ['clock.now']
  const compactConfig = (scope: Scope | string) => {
    const { summaryBudget } = typeof scope === 'string' ? routes.resolve(scope) : route(scope)
    const config = options.context ?? DEFAULT_CONTEXT_CONFIG
    return {
      ...config,
      maxSummaryTokens: Math.min(config.maxSummaryTokens, summaryBudget.maxOutputTokens),
      summaryBudget,
    }
  }
  const policy = (assistant: string, id: string) =>
    id.startsWith('calendar.')
      ? { dispatchTimeoutMs: 30000, executionTimeoutMs: 30000, maxRetries: 0 }
      : policyFor(options.toolPolicy ?? {}, assistant, id)
  const declarations = catalog.installedTools(owner)
  function settingsOf(assistantId: string) {
    const { main, compact, primary, recipient } = routes.resolve(assistantId)
    const provider = main.provider,
      compactProvider = compact.provider
    const { summaryBudget, triggerRatio, keepRecentTurns, maxSummaryTokens } = compactConfig(assistantId)
    const visibleSettings = {
      plugins: [
        ...enabled,
        ...(manifest ? [manifest.id] : []),
        ...(options.installedSkills?.(assistantId).map((p) => p.id) ?? []),
      ],
      destination: provider.destination ?? 'local',
      proxied: !!provider.proxied,
      contextWindow: primary.contextWindow,
      maxOutputTokens: primary.maxOutputTokens,
      compact: {
        ...(main !== compact ? { separate: true } : {}),
        profile: compactProvider.profileId,
        destination: compactProvider.destination ?? 'local',
        proxied: !!compactProvider.proxied,
        model: compactProvider.model,
        triggerRatio,
        keepRecentTurns,
        maxSummaryTokens,
      },
      tools: declarations.map((t) => ({
        id: t.id,
        bound: bindings.includes(t.id),
        egress: t.egress.kind === 'none' ? [] : [...t.egress.hosts],
        ...policy(owner.assistantId, t.id),
      })),
    }
    return {
      ...visibleSettings,
      configurationId: fingerprint({ recipient, bindings, summaryBudget, visibleSettings, fileSelection: 1 }),
    }
  }
  const access: Awaited<ReturnType<typeof localPolicy>> = await localPolicy(
    db,
    owner,
    (scope) => {
      if (options.localDeviceKey && scope.conversationId.startsWith('codex:')) {
        return { deviceAllowed: true, profileId: 'codex', compactProfile: 'codex', destination: '当前 Codex 对话' }
      }
      const r = route(scope)
      return {
        deviceAllowed: r.recipient === routes.resolve(scope.assistantId).recipient,
        profileId: r.primary.profileId,
        compactProfile: r.summaryBudget.profileId,
        destination: (options.localDeviceKey ? '本机 → ' : 'Aria 服务端 → ') + r.destination,
      }
    },
    () => routes.policy(),
    bindings,
    enabled,
    recorder,
    assistants,
    declarations.map((t) => t.id),
    manifest?.id,
  )
  if (conversationPlugin)
    await conversationPlugin.init(async (assistantId) => {
      const { disabled } = await access.preferences({ ...owner, assistantId })
      return !disabled.includes(conversationPlugin.manifest.id)
    })
  const pruneDirectories = project
    ? () =>
        access.pruneSubdirectories(async (targets) => {
          const missing = new Set<string>()
          for (let start = 0; start < targets.length; start += 64) {
            const directories = targets.slice(start, start + 64)
            try {
              const result: unknown = JSON.parse(
                await project.bridge({ kind: 'missingDirectories', directories }, AbortSignal.timeout(3000)),
              )
              if (
                !Array.isArray(result) ||
                !result.every((i) => Number.isInteger(i) && i >= 0 && i < directories.length)
              )
                continue
              for (const i of result) missing.add(directories[i]!.identity)
            } catch {
              // A missing response cannot revoke a grant.
              break
            }
          }
          return missing
        })
    : undefined
  const gateway: Gateway = new Gateway(
    db,
    owner.userId,
    access,
    recorder,
    async () => agent.invalidate(),
    async () => agent.recoverCalendar(),
    options.localDeviceKey,
    pruneDirectories,
  )
  const devices: DeviceManagement = {
    chooseDirectory: gateway.chooseDirectory.bind(gateway),
    browse: (principal, query) => gateway.browse(principal, query),
    async selectDirectory(principal, change, id) {
      if (
        !change ||
        change.confirm !== true ||
        !Number.isSafeInteger(change.version) ||
        !Number.isSafeInteger(change.revision) ||
        !Object.hasOwn(change, 'directory') ||
        Object.keys(change).length !==
          4 +
            Number(change.enableFilePlugin === true) +
            Number(change.forConversation === true) +
            Number(change.additional !== undefined) +
            Number(change.model !== undefined) ||
        (change.enableFilePlugin !== undefined && (change.enableFilePlugin !== true || !change.directory)) ||
        (change.model !== undefined && (id !== undefined || !change.model?.id)) ||
        (change.forConversation !== undefined && (change.forConversation !== true || !change.directory)) ||
        (change.additional !== undefined &&
          (!change.forConversation ||
            !Array.isArray(change.additional) ||
            !change.additional.length ||
            change.additional.length > 15))
      )
        throw Error('INVALID_MESSAGE')
      const targets = change.directory === null ? [] : [change.directory, ...(change.additional ?? [])]
      if (targets.length > 1 && !(await gateway.status(principal)).multipleDirectoriesSupported)
        throw Error('DEVICE_UPDATE_REQUIRED')
      for (const [i, d] of targets.entries()) {
        if (
          !d ||
          typeof d.rootId !== 'string' ||
          typeof d.identity !== 'string' ||
          typeof d.path !== 'string' ||
          Object.keys(d).length !== 3
        )
          throw Error('INVALID_MESSAGE')
        if (
          targets
            .slice(0, i)
            .some(
              (prev) =>
                prev.rootId === d.rootId &&
                (!prev.path ||
                  !d.path ||
                  prev.path === d.path ||
                  d.path.startsWith(prev.path + '/') ||
                  prev.path.startsWith(d.path + '/')),
            )
        )
          throw Error('DIRECTORY_OVERLAP')
        const page = await gateway.browse(
          principal,
          {
            rootId: d.rootId,
            path: d.path,
            revision: change.revision,
            ...(change.forConversation ? { forConversation: true } : {}),
          },
          true,
        )
        if (page.identity !== d.identity) throw Error('ROOT_CHANGED')
      }
      const scope = { ...principal, conversationId: id ?? randomUUID() }
      // Both writes and their audit entries share the conversation transaction.
      // Check the original revision before enabling the plugin advances it.
      let enabledFiles = false
      const bind = async () => {
        await access.selectDirectory(scope, change)
        if (change.enableFilePlugin)
          enabledFiles = await access.setPreference(principal, {
            id: 'files',
            enabled: true,
            revision: change.revision,
          })
      }
      if (change.model) {
        await routes.select(scope, change.model, (write, swap) =>
          agent.configure(
            scope,
            true,
            async () => {
              await write()
              await bind()
            },
            swap,
          ),
        )
      } else
        await agent.configure(scope, !id || scope.conversationId.startsWith('codex:'), bind, undefined, 'directory')
      if (enabledFiles) await gateway.resync()
      else await gateway.syncDirectories()
      return scope.conversationId
    },
    status: gateway.status.bind(gateway),
    issue: gateway.issue.bind(gateway),
    change: gateway.change.bind(gateway),
  }
  const inventory = [
    ...catalog.inventory,
    ...(manifest ? [{ ...manifest, kind: 'conversation' as const, skills: [] }] : []),
  ]
  const list = (principal: Principal): Promise<PluginPanel> =>
    db.transaction(async () => {
      const { revision, disabled } = await access.preferences(principal)
      const { assistantId } = principal
      const history = await recorder.history(principal.userId, assistantId)
      return {
        assistantId,
        revision,
        history,
        plugins: inventory.map((plugin) => ({
          ...plugin,
          enabled: !disabled.includes(plugin.id),
          tools: declarations
            .filter((t) => t.id.startsWith(plugin.id + '.'))
            .map(({ id, description, permissionReason, target, effect, egress }) => ({
              id,
              description,
              permissionReason,
              target,
              effect,
              bound: bindings.includes(id),
              enabled: bindings.includes(id) && !disabled.includes(id),
              egress: egress.kind === 'none' ? [] : [...egress.hosts],
              ...policy(assistantId, id),
            })),
        })),
      }
    })
  const management: PluginManagement = {
    list,
    async change(principal, change) {
      const changed = await db.transaction(async () => {
        const updated = await access.setPreference(principal, change)
        if (updated && !change.enabled && change.id === manifest?.id)
          await conversationPlugin?.disable(principal.assistantId)
        return updated
      })
      if (changed) await gateway.resync()
      return list(principal)
    },
  }
  const tools = new ToolService(
    db,
    catalog,
    registry,
    access,
    gateway,
    options.receiptKey,
    { append: recorder.append.bind(recorder) },
    reads,
    profile,
    project,
  )
  const contextFor = (assistantId: string | Scope) =>
    new ContextService(
      db,
      { read: conversations.read.bind(conversations) },
      access,
      { summarize: (input) => route(input.ref).compact.models.summarize(input) },
      systemClock,
      compactConfig(assistantId),
    )
  for (const id of assistants) contextFor(id)
  const context: ContextManager = {
    prepare: (input) => contextFor(input.scope).prepare(input),
    compact: (input) => contextFor(input.scope).compact(input),
    removeConversation: (scope) => contextFor(scope.assistantId).removeConversation(scope),
    invalidate: (scope, reason) => contextFor(scope.assistantId).invalidate(scope, reason),
  }
  const agent = new Agent(
    db,
    conversations,
    tasks,
    context,
    access,
    () => gateway.resync(),
    {
      profile,
      taskUsage: models.taskUsage.bind(models),
      async removeConversation(scope) {
        await options.handoff?.clear(scope)
        await conversationPlugin?.clear(scope)
        await models.removeConversation(scope)
        await routes.removeConversation(scope)
      },
      interpret: (input) => route(input.ref).main.models.interpret(input),
      selectFiles: (input) => route(input.ref).main.models.selectFiles(input),
      decide: (input) => route(input.ref).main.models.decide(input),
    },
    catalog,
    tools,
    new CalendarService(
      new CalendarStore(db, options.receiptKey, recorder),
      access,
      catalog,
      options.calendarTransport ?? gateway,
      (scope) => profile(scope).profileId,
      options.calendarNow ?? Date.now,
    ),
    { recordDeletion: recorder.recordDeletion.bind(recorder) },
    conversationPlugin,
    options.handoff,
    project,
    !!options.localDeviceKey,
  )
  const actions: UserActions = { act: agent.act.bind(agent) }
  const commands: AgentCommands = {
    leave: agent.leave.bind(agent),
    decide: agent.decide.bind(agent),
    create: agent.create.bind(agent),
    organize: agent.organize.bind(agent),
    async remove(scope) {
      await agent.remove(scope)
      routes.forget(scope)
      await gateway.syncDirectories()
    },
    submit: agent.submit.bind(agent),
  }
  const queries: AgentQueries = {
    list: agent.list.bind(agent),
    toolCall: agent.toolCall.bind(agent),
    snapshot: async (scope) => ({ ...(await agent.snapshot(scope)), conversationModel: routes.conversation(scope) }),
    events: agent.events.bind(agent),
    subscribe: agent.subscribe.bind(agent),
    subscribePreview: agent.subscribePreview,
  }
  const probe: ModelProbe = { test: (target, id) => routes.resolve(id)[target].models.probe() }
  function codexId(assistant: string, id: string, recipient: string) {
    return 'codex:' + fingerprint([assistant, id, recipient])
  }
  async function copyDirectory(next: Scope, source: HandoffDirectory) {
    const { assistantId } = next
    const { conversationId, recipient, files } = source
    const prior = {
      ...owner,
      assistantId,
      conversationId: recipient ? codexId(assistantId, conversationId, recipient) : conversationId,
    }
    const { revision } = await access.preferences(next)
    const current = await access.fileScope(prior)
    if (!current || fingerprint(current) !== fingerprint(files) || (await access.fileScope(next)))
      throw Error('DIRECTORY_CHANGED')
    // Copy only the selected relative paths and identities. Never fall back
    // to assistant-wide roots when a conversation disabled or lost access.
    const [directory, ...additional] = (current.state === 'selected' ? (current.directories ?? []) : []).map(
      ({ rootId, path, identity }) => ({ rootId, path, identity }),
    )
    if (current.state === 'selected' && !directory) throw Error('DIRECTORY_CHANGED')
    await access.selectDirectory(next, {
      version: 0,
      revision,
      confirm: true,
      directory: directory ?? null,
      ...(directory && { forConversation: true }),
      ...(additional.length && { additional }),
    })
  }
  const syncDirectory = () => gateway.syncDirectories().catch(() => console.error('HANDOFF_DIRECTORY_SYNC_FAILED'))
  function selectModel(
    principal: Principal,
    action: import('@aria/contracts').ConversationModelChange,
    conversationId: string,
    create: boolean,
    commit?: (route: string) => Promise<void>,
    history?: { title?: string; archived?: boolean },
    directory?: HandoffDirectory,
  ) {
    const scope = { ...principal, conversationId }
    return routes.select(
      scope,
      action,
      (write, swap) =>
        agent.configure(
          scope,
          create,
          async () => {
            const changed = await write()
            if (create && directory) await copyDirectory(scope, directory)
            if (create && history?.title) await conversations.organize(scope, { title: history.title })
            if (create && history?.archived) await conversations.organize(scope, { archived: true })
            if (changed && !create) {
              if (await access.blocksModelChange(scope)) throw Error('MODEL_PROTECTED')
              await context.invalidate(scope, 'PROFILE_CHANGED')
              const recorded = await conversations.record({ scope, type: 'model.changed', data: changed })
              if (!recorded.ok) throw Error(recorded.code)
            }
          },
          swap,
        ),
      commit,
    )
  }
  const modelSettings: ModelSettings = {
    list: (p) => routes.list(p),
    select: (p, action, id) => selectModel(p, action, id ?? randomUUID(), !id),
    probe: (p, id, revision) => routes.probe(p, id, revision),
    change: (p, action) =>
      routes.change(p, action, async (write, swap, recipient, changed, needsIdle) => {
        const commit = async () => {
          await db.transaction(async () => {
            await write()
            if (changed) await access.changeRecipient(recipient)
          })
          swap()
        }
        if (needsIdle) await agent.worker.changeModels(commit)
        else await commit()
        if (changed) await gateway.resync()
      }),
  }
  const localModels: LocalModels = {
    subscribe: routes.clients.subscribe.bind(routes.clients),
    claim: routes.clients.claim.bind(routes.clients),
    deliver: routes.clients.deliver.bind(routes.clients),
  }
  const log: ModelRequestLog = {
    async search(scope) {
      const rows = await models.search(scope)
      const legacy = rows.filter((r) => !r.localBinding && r.model === '本机模型' && r.destination === '本机直连')
      if (legacy.length) {
        const routes = await recorder.conversationRoutes(scope)
        for (const row of legacy) {
          const started = new Date(row.startedAt).getTime()
          row.localBinding = routes.findLast((route) => route.at <= started)?.binding ?? null
        }
      }
      return rows
    },
  }
  // Only the private desktop host creates this capability, after resolving the saved
  // assistant, session and recipient. Neither the model nor workspace RPC supplies a scope.
  function codexTools(assistantId: string, id: string, recipient: string) {
    if (!options.localDeviceKey || !assistants.includes(assistantId) || !id || !recipient) throw Error('FORBIDDEN')
    const principal = { ...owner, assistantId }
    const forRecipient = (target: string) => ({
      ...principal,
      conversationId: codexId(assistantId, id, target),
    })
    const scope = forRecipient(recipient)
    const status = async (resultFor?: string) => {
      try {
        return await agent.deviceStatus(scope, resultFor)
      } catch (e) {
        if (e instanceof Error && e.message === 'NOT_FOUND' && !resultFor)
          return { call: null, detail: null, write: null, permission: null, offline: false, output: undefined }
        throw e
      }
    }
    return {
      schemas: [
        ...fileCapabilities(true, true, '', true),
        ...declarations
          .filter((t) => calendarTool(t, '1.0.0'))
          .map(({ id, description, inputSchema }) => ({ id, description, inputSchema })),
      ],
      fileScope: () => access.fileScope(scope),
      async inheritDirectory(source: HandoffDirectory, commit: () => Promise<void>) {
        await agent.configure(scope, true, async () => {
          await copyDirectory(scope, source)
          await commit()
        })
        await syncDirectory()
      },
      // A confirmed switch after an unanswered first turn may carry only the
      // unused directory selection. Never reuse a recipient's grants or tasks.
      async moveDirectory(
        target: string,
        expected: import('@aria/contracts').ConversationFiles,
        commit: () => Promise<void>,
      ) {
        if (!target || target === recipient || recipient === 'todo' || target === 'todo') throw Error('FORBIDDEN')
        const next = forRecipient(target)
        await agent.configure(next, true, async () => {
          await copyDirectory(next, { conversationId: id, recipient, files: expected })
          for (const current of [scope, next]) {
            const { call, write, permission } = await agent.deviceStatus(current)
            if (call || write || permission) throw Error('HANDOFF_BLOCKED')
          }
          await agent.remove(scope)
          await commit()
        })
        // The recipient and scope are already committed. A disconnected
        // device gets the current scopes again on its next policy sync.
        await gateway.syncDirectories().catch(() => console.error('CODEX_DIRECTORY_SYNC_FAILED'))
      },
      async select(change: import('@aria/contracts').FileScopeChange) {
        if (!change || change.model || (change.directory && change.forConversation !== true))
          throw Error('INVALID_MESSAGE')
        await devices.selectDirectory(principal, change, scope.conversationId)
        return access.fileScope(scope)
      },
      async check() {
        if ((await access.check({ scope, operation: 'model_input', profileId: 'codex' })).decision !== 'allow')
          throw Error('MODEL_PROTECTED')
      },
      start: async (tool: string, args: Record<string, unknown>, turn: string, userRequest = '') => {
        if (
          tool === 'files.write' &&
          (!requestsFileWrite(userRequest) ||
            !fileCapabilities(true, true, userRequest, true).some((t) => t.id === tool))
        )
          throw Error('PERMISSION_DENIED')
        return agent.startDevice(
          scope,
          tool,
          args,
          turn,
          undefined,
          tool === 'files.write' && !asksWritePreview(userRequest),
        )
      },
      // Only the local todo editor can request an alarm. It is intentionally
      // outside the model-visible calendar.create input schema.
      scheduleTodo: (args: Record<string, unknown>, turn: string, reminder?: number) => {
        if (recipient !== 'todo') throw Error('FORBIDDEN')
        return agent.startDevice(scope, 'calendar.create', args, turn, reminder)
      },
      status,
      subscribe: (wake: () => void) => agent.subscribe(scope, wake),
      decide: (a: import('@aria/contracts').PermissionAction) => agent.decide(scope, a),
      act: (a: import('@aria/contracts').WriteAction) => agent.act(scope, a),
      finish: () => agent.finishDevice(scope),
      async remove() {
        try {
          await commands.remove(scope)
        } catch (e) {
          if (!(e instanceof Error && e.message === 'NOT_FOUND')) throw e
        }
      },
    }
  }
  let expiry: NodeJS.Timeout | undefined
  return {
    runs: agent.runs.bind(agent),
    control: agent.control.bind(agent),
    projectWorkspace: agent.workspace.bind(agent),
    guide: agent.guide.bind(agent),
    scratchBatch: agent.scratchBatch.bind(agent),
    projectChange: agent.projectChange.bind(agent),
    projectReceipt: agent.projectReceipt.bind(agent),
    devices,
    codexTools,
    actions,
    acceptDevice: gateway.accept.bind(gateway),
    commands,
    queries,
    log,
    audit,
    get settings() {
      return settingsOf(owner.assistantId)
    },
    modelSettings,
    // Reserved IDs are private to the host, never accepted by workspace commands.
    async createHandoffTarget(
      scope: Scope,
      action: import('@aria/contracts').ConversationModelChange,
      history?: { title?: string; archived?: boolean },
      commit?: (route: string) => Promise<void>,
      directory?: HandoffDirectory,
    ) {
      const result = await selectModel(scope, action, scope.conversationId, true, commit, history, directory)
      if (directory) await syncDirectory()
      return result
    },
    reselectHandoffTarget(
      scope: Scope,
      action: import('@aria/contracts').ConversationModelChange,
      commit: (route: string) => Promise<void>,
    ) {
      return selectModel(scope, action, scope.conversationId, false, commit)
    },
    localModels,
    modelFor(assistantId: string) {
      const {
        main: { provider },
        recipient,
      } = routes.resolve(assistantId)
      return {
        model: provider.model,
        profile: provider.profileId,
        modelRouteId: recipient,
        ...(provider.reasoningEffort ? { reasoningEffort: provider.reasoningEffort } : {}),
      }
    },
    plugins: management,
    textSkills: (assistantId: string) => catalog.textSkills({ ...owner, assistantId }),
    async settingsFor(assistantId: string): Promise<RuntimeSettings> {
      const { disabled } = await access.preferences({ ...owner, assistantId })
      const settings = settingsOf(assistantId)
      if (assistantId === 'main' && !disabled.length) return settings
      const tools = settings.tools
        .filter((t) => !disabled.includes(t.id) && !disabled.includes(t.id.split('.')[0]!))
        .map((t) => ({ ...t, ...policy(assistantId, t.id) }))
      return {
        ...settings,
        tools,
        plugins: settings.plugins.filter((id) => !disabled.includes(id)),
        configurationId: fingerprint({ assistantId, tools, disabled, base: settings.configurationId }),
      }
    },
    probe,
    get profile() {
      return routes.resolve(owner.assistantId).main.provider.profileId
    },
    get model() {
      return routes.resolve(owner.assistantId).main.provider.model
    },
    async start() {
      await models.recover()
      if (options.localDeviceKey) await agent.recoverDeviceTurns()
      await agent.invalidate()
      expiry = setInterval(
        () =>
          void agent
            .invalidate()
            .then(() => agent.recoverCalendar())
            .catch(() => console.error('PERMISSION_SCAN_FAILED')),
        15000,
      )
      expiry.unref()
      await agent.worker.start()
      await agent.recoverCalendar()
    },
    idle: () => agent.worker.idle(),
    stop: async () => {
      clearInterval(expiry)
      await agent.worker.stop()
      await gateway.close()
      await routes.close()
    },
  }
}
export type Runtime = Awaited<ReturnType<typeof createRuntime>>

export { validBudget } from '../modules/models/internal/client.js'
export { conservativeCounter } from '../modules/context/internal/tokens.js'
