import { fitsWriteBudget } from '../../../platform/file-budget.js'
import { scratchPreview } from '../../../platform/project.js'
import { fingerprint } from '../../../platform/hash.js'
import { scanTools } from './eligibility.js'
import { requestsFileWrite } from '../../../platform/file-write-request.js'
import { protect, unprotect } from '../../../platform/sealed.js'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Scope } from '../../../platform/scope.js'
import type { Database } from '../../../platform/db.js'
import type {
  PermissionCard,
  PermissionChoice,
  FileWritePreview,
  FileCandidate,
  FileChoices,
  ReportFilter,
  FileFilter,
} from '@aria/contracts'
import { fileSearch, requestedTextFile, wantsFileSelection, readable, pathOnly } from './files.js'
import { matchReports, reportSearch } from './reports.js'
import type { DeviceTransport } from '../../devices/contract/index.js'
import type { AccessDecision, PluginPolicy, ReadAccess } from '../../access/contract/index.js'
import type { AuditEvent, AuditWriter } from '../../audit/contract/index.js'
import type { SkillCatalog } from '../../plugins/contract/index.js'
import type { ReadLedger, ReadCall, ReadSpec } from '../../tasks/contract/index.js'
import type {
  ToolExecution,
  ToolContext,
  ProposedRead,
  ToolUpdate,
  NextRead,
  Ticket,
  Receipt,
  ToolNotice,
} from '../contract/index.js'
import { digestText, fileArguments, fileCapabilities, writeArguments, writeHandler } from './session-files.js'
import { execute, type Registry } from './builtins.js'
type Dispatch = ProposedRead & Pick<ReadSpec, 'sessionFile' | 'writePlan' | 'shellScope'>
function searchTool(id: string): id is 'files.search' | 'reports.search' {
  return id === 'files.search' || id === 'reports.search'
}
function deviceTool(id: string): id is import('../../devices/contract/index.js').DeviceRead['tool'] {
  return searchTool(id) || id === 'files.write' || id === 'files.read' || id === 'reports.read'
}
function fileDisplay(id: string) {
  return ['files.list', 'files.stat', 'files.count', 'files.read', 'files.search', 'files.write'].includes(id)
}
function filePath(id: string, query: string) {
  return id === 'files.read' ? requestedTextFile(query) : requestedFile(query)
}

// 只接受当前用户消息中唯一、明确指定的路径。不能让模型从历史、文件正文或路径后缀中另选文件。
function requestedFile(text: string) {
  const raw = text.trim()
  if (/^grep\s/iu.test(raw)) return null
  const prefix =
    /^(?:请帮我|请|帮我)?(?:总结|读取|分析|概括|提取)(?:一下)?(?:这份)?(?:周报目录里的|(?:周报)?(?=[\s：:“「"`《]))/u
  const value = raw.replace(prefix, '').replace(/^[\s：:]+/u, '')
  if (!prefix.test(raw) && /^(?:请|帮我|总结|读取|概括|分析|提取)/u.test(raw)) return null
  const file = value.replace(/^[“「"`《](.+)[”」"`》]$/u, '$1')
  return file.endsWith('.md') && file.indexOf('.md') === file.length - 3 ? file : null
}

function notice(call: ReadCall, type: ToolNotice['type'], data: Record<string, unknown> = {}): ToolNotice {
  return {
    type,
    data: {
      callId: call.callId,
      toolId: call.sessionFile?.id ?? call.toolId,
      version: call.toolVersion ?? call.version,
      attempt: call.attempt,
      target: deviceTool(call.toolId) || fileDisplay(call.toolId) ? 'device' : 'server',
      ...data,
    },
  }
}
function update(call: ReadCall, ...notices: ToolNotice[]): ToolUpdate {
  return { taskId: call.taskId, stepId: call.stepId, notices }
}

export class ToolService implements ToolExecution {
  constructor(
    private db: Database,
    private catalog: SkillCatalog,
    private registry: Registry,
    private access: ReadAccess & Pick<PluginPolicy, 'preferences'>,
    private device: DeviceTransport,
    private receiptKey: Buffer = randomBytes(32),
    private audit: AuditWriter,
    private reads: ReadLedger,
    private route: (scope: Scope) => { profileId: string; recipient: string },
    private project?: import('../../../platform/project.js').ProjectLog,
  ) {}
  private async scriptInputs(input: Dispatch): Promise<Record<string, string>> {
    const paths = input.params.files
    if (!Array.isArray(paths) || !paths.length) return {}
    const { scope, taskId, seq, skillId, version } = input
    const selection = await this.access.fileScope(scope)
    if (selection?.state !== 'selected') throw Error('PERMISSION_DENIED')
    const rows = await this.reads.results(scope, taskId, seq)
    const files: Record<string, string> = Object.create(null)
    for (const path of paths) {
      const read = rows.findLast(
        (row) =>
          row.sessionFile?.id === 'files.read' && row.toolId === 'files.read' && row.params.relativePath === path,
      )
      if (
        !read ||
        read.sessionFile?.scopeVersion !== selection.version ||
        read.skillId !== skillId ||
        read.version !== version ||
        read.recipient !== this.route(scope).recipient ||
        (await this.guard(read)).code !== 'OK'
      )
        throw Error('PERMISSION_DENIED')
      files[path] = unprotect(this.receiptKey, read.callId, read.data)
    }
    return files
  }
  private async inspect(input: Dispatch & { callId: string }) {
    const { scope, skillId, version, toolId, params } = input
    const current = skillId ? await this.catalog.load({ assistant: scope, skillId, version }) : undefined
    if (current && !current.ok) return { code: 'VERSION_MISMATCH', policyRevision: 0 } as const
    const result = input.sessionFile
      ? await this.catalog.load({ assistant: scope, skillId: 'files.lookup', version: '1.0.0' })
      : current
    if (!result?.ok) return { code: 'VERSION_MISMATCH', policyRevision: 0 } as const
    if (input.binding !== result.skill.binding) return { code: 'VERSION_MISMATCH', policyRevision: 0 } as const
    if (input.binding) {
      const { skill } = result
      const checked = await scanTools(this.access, [{ scope, ...this.route(scope), skill }])
      if (
        checked.some(
          ({ tool, access }) =>
            access.decision === 'deny' && (tool.id === toolId || !skill.optionalTools?.includes(tool.id)),
        )
      )
        return { code: 'PERMISSION_DENIED', policyRevision: 0 } as const
    }
    const writing = toolId === 'files.write' && input.sessionFile?.id === toolId
    const decl = result.skill.tools.find((t) => t.id === (writing ? 'files.read' : toolId))
    const toolVersion = result.skill.toolVersions?.[toolId] ?? result.skill.version
    const impl = decl?.implementation
    let command = impl?.kind === 'shell' ? impl.command : undefined
    const workspace = command?.mode === 'read' || command?.mode === 'scratch'
    const selection = workspace ? await this.access.fileScope(scope) : undefined
    const directory =
      selection?.state === 'selected' && selection.directories?.length === 1 ? selection.directories[0] : undefined
    if (workspace && (!directory || (input.shellScope !== undefined && input.shellScope !== selection?.version)))
      return { code: 'PERMISSION_DENIED', policyRevision: 0 } as const
    if (directory && this.project && command) {
      const { settings } = await this.project.environment(scope.assistantId, directory)
      if (settings) command = { ...command, settings, timeoutMs: settings.timeout * 1000 }
    }
    const resolved =
      decl && impl?.kind === 'shell' && command
        ? {
            ...decl,
            implementation: {
              ...impl,
              command,
              ...(directory ? { directory } : {}),
              execution: {
                assistantId: scope.assistantId,
                conversationId: scope.conversationId,
                taskId: input.taskId,
                callId: input.callId,
                session: fingerprint([
                  scope,
                  input.taskId,
                  input.binding,
                  command.settings,
                  this.route(scope).recipient,
                  selection?.version,
                  directory,
                ]),
              },
            },
          }
        : decl
    const handler = writing ? writeHandler : resolved && this.registry.resolve(resolved, toolVersion)
    if (impl?.kind === 'codex') {
      const active = await this.catalog.load({ assistant: scope, skillId })
      if (!active.ok || active.skill.version !== version)
        return { code: 'VERSION_MISMATCH', policyRevision: 0 } as const
    }
    const meta = {
      toolVersion,
      ...(impl ? { localTool: impl.kind } : {}),
      ...(command
        ? {
            shellMode: command.mode,
            managedShell: !!command.settings?.managed?.length,
            shellLabel: [
              '/bin/bash',
              command.timeoutMs / 1000 + ' 秒',
              ...(command.settings
                ? [
                    'PATH ' + (command.settings.path === 'brew' ? 'Homebrew 优先' : '系统优先'),
                    ...(command.settings.managed ?? []),
                    command.mode === 'scratch' && command.settings.build ? '构建文件上限 64 MiB' : '',
                    command.mode === 'scratch' && command.settings.gradle
                      ? '允许 Gradle 绑定 UDP 文件锁端口，禁止外联'
                      : '',
                    Object.entries(command.settings.env)
                      .map(([k, v]) => k + '=' + v)
                      .join(' '),
                  ]
                : []),
            ]
              .filter(Boolean)
              .join(' · '),
          }
        : {}),
      ...(selection ? { shellScope: selection.version } : {}),
      ...(impl?.kind === 'extension' ? { endpoint: impl.label } : impl?.kind === 'https' ? { endpoint: impl.url } : {}),
      ...(impl?.kind === 'extension' && impl.isolated ? { isolatedExtension: true } : {}),
    }
    if ('shellLabel' in input && input.shellLabel && input.shellLabel !== meta.shellLabel)
      return { code: 'PERMISSION_DENIED', policyRevision: 0 } as const
    if (!decl || !handler || !handler.validate(params)) return { code: 'INVALID_INPUT', policyRevision: 0 } as const
    const files = impl?.kind === 'codex' ? await this.scriptInputs(input) : undefined
    const access = await this.access.check({
      scope,
      operation: writing ? 'tool_write' : 'tool_read',
      profileId: this.route(scope).profileId,
      toolId,
      permission: writing ? 'file.write' : decl.permission,
      target: decl.target,
      ...(impl ? { localTool: impl.kind } : {}),
      ...(command ? { shellMode: command.mode } : {}),
      resource: { ...input, ...meta, recipient: this.route(scope).recipient },
    })
    if (input.binding) {
      const active = await this.catalog.load({ assistant: scope, skillId })
      if (!active.ok || active.skill.binding !== input.binding || active.skill.version !== version)
        return { code: 'VERSION_MISMATCH', policyRevision: 0 } as const
    }
    if (access.decision === 'request')
      return {
        code: 'PERMISSION_REQUIRED',
        ...meta,
        purpose: writing
          ? '确认后仅写入此文件一次，不自动重试。'
          : input.sessionFile?.id === 'files.count'
            ? '仅统计授权范围内的普通文件和子目录数量，不返回文件名或正文。'
            : input.sessionFile?.id === 'files.list'
              ? '浏览所示目录的一页条目，不读取正文。'
              : input.sessionFile?.id === 'files.stat'
                ? '查询所示路径的类型、大小和修改时间，不读取正文。'
                : toolId === 'files.search' && (params.filter as FileFilter)?.mode === 'count'
                  ? '只统计授权目录内的普通文件数量，不返回文件名或正文。'
                  : decl.permissionReason,
        policyRevision: access.policyRevision,
      } as const
    if (access.decision !== 'allow')
      return { code: 'PERMISSION_DENIED', policyRevision: access.policyRevision } as const
    return {
      code: 'OK',
      handler,
      files,
      canReadFiles: result.skill.tools.some((t) => t.id === 'files.read'),
      ...meta,
      grantId: access.grantId,
      directory: access.directory,
      additional: access.additional,
      sources: access.sources,
      policyRevision: access.policyRevision,
    } as const
  }
  private async guard(input: Dispatch & { callId: string }) {
    try {
      return await this.inspect(input)
    } catch {
      return { code: 'PERMISSION_DENIED', policyRevision: 0 } as const
    }
  }
  private auditEvent(call: ReadCall, event: AuditEvent, code: string) {
    return this.audit.append({
      scope: call.scope,
      taskId: call.taskId,
      callId: call.callId,
      toolId: call.sessionFile?.id ?? call.toolId,
      version: call.toolVersion ?? call.version,
      policyRevision: call.policyRevision,
      attempt: call.attempt,
      event,
      code,
    })
  }
  private async sessionAccess(scope: Scope, query: string) {
    const result = await this.catalog.load({ assistant: scope, skillId: 'files.lookup', version: '1.0.0' })
    if (!result.ok) return { views: [] }
    const check = async (id: string) => {
      const decl = result.skill.tools.find((t) => t.id === id)
      if (!decl) return
      const access = await this.access.check({
        scope,
        operation: 'tool_read',
        profileId: this.route(scope).profileId,
        toolId: id,
        permission: decl.permission,
        target: decl.target,
      })
      return access.decision === 'allow' && access.directory && access.rootId ? access : undefined
    }
    const search = await check('files.search')
    const read = await check('files.read')
    return { views: fileCapabilities(!!search, !!read, query, this.device.supportsFileWrite()), access: search ?? read }
  }
  async sessionFiles(scope: Scope, query: string) {
    return (await this.sessionAccess(scope, query)).views
  }
  directSkill(query: string, scoped = false) {
    // A compound request needs the model to continue from search/read to the write preview.
    if (
      scoped &&
      this.device.supportsFileWrite() &&
      !/^(?:grep|find|count)\s/iu.test(query.trim()) &&
      requestsFileWrite(query)
    )
      return
    const filter = fileSearch(query)
    if (
      scoped &&
      filter &&
      !/^(?:grep|find|count)\s/iu.test(query.trim()) &&
      !requestedTextFile(query) &&
      filter.mode !== 'count' &&
      /(?:授权|所选|选中)(?:的)?(?:目录|文件夹)|(?:目录|项目|文件夹)(?:的)?(?:结构|层级|布局|概况)|(?:扫描|浏览|遍历|梳理|探索|分析)(?:一下)?(?:当前|这个|已授权的?|所选的?)?(?:项目|目录|文件夹)/u.test(
        query,
      )
    )
      return
    if (filter || requestedTextFile(query)) return 'files.lookup'
    if (/^(?:grep|find)(?:\s|$)/iu.test(query.trim())) throw Error('INVALID_SEARCH')
  }
  async eligible(scope: Scope, skill: import('../../plugins/contract/index.js').LoadedSkill) {
    const candidates = await scanTools(this.access, [{ scope, ...this.route(scope), skill }])
    if (skill.shell) return candidates.some(({ access }) => access.decision !== 'deny')
    return candidates.every(({ tool, access }) => access.decision !== 'deny' || skill.optionalTools?.includes(tool.id))
  }
  async available(
    ctx: ToolContext,
    query: string,
    hasResults: boolean,
    sessionFiles = false,
    expectedBinding?: string,
  ) {
    const result = await this.catalog.load({ assistant: ctx.scope, skillId: ctx.skillId, version: ctx.version })
    if (!result.ok) throw Error('SKILL_UNAVAILABLE')
    const ids: string[] = []
    const schemas: Record<string, Record<string, unknown>> = {}
    const readRoots = new Map<string, string>()
    const notices: ToolNotice[] = []
    const filter =
      hasResults || sessionFiles
        ? null
        : ctx.skillId === 'files.lookup' || result.skill.tools.some((t) => t.id === 'files.search')
          ? fileSearch(query)
          : ctx.skillId === 'reports.weekly' || result.skill.tools.some((t) => t.id === 'reports.search')
            ? reportSearch(query)
            : null
    const search = !!filter
    const skill = result.skill
    if (skill.binding !== expectedBinding) throw Error('SKILL_UNAVAILABLE')
    const eligible = await scanTools(this.access, [
      {
        scope: ctx.scope,
        ...this.route(ctx.scope),
        skill: {
          ...skill,
          tools: skill.tools.filter((t) => !(sessionFiles && t.id.startsWith('files.')) && searchTool(t.id) === search),
        },
      },
    ])
    if (
      skill.optionalTools &&
      eligible.some(({ tool, access }) => access.decision === 'deny' && !skill.optionalTools?.includes(tool.id))
    )
      throw Error('PERMISSION_DENIED')
    for (const { tool: t, access: d } of eligible) {
      if (d.decision !== 'deny') {
        if (search && d.rootId) {
          const update = await this.register({
            ...ctx,
            toolId: t.id,
            providerCallId: 'search_' + randomUUID(),
            params: { rootId: d.rootId, filter },
          })
          return { ids, notices, schemas, readRoots, search: update }
        }
        ids.push(t.id)
        if (d.rootId) {
          readRoots.set(t.id, d.rootId)
          const { relativePath } = t.inputSchema.properties as Record<string, object>
          const path = filePath(t.id, query)
          schemas[t.id] = {
            ...t.inputSchema,
            required: ['relativePath'],
            properties: { relativePath: path ? { ...relativePath, enum: [path] } : relativePath },
          }
        }
      } else {
        if (skill.optionalTools?.includes(t.id)) continue
        const data = {
          callId: randomUUID(),
          toolId: t.id,
          target: t.target,
          version: result.skill.toolVersions?.[t.id] ?? ctx.version,
          attempt: 0,
          policyRevision: d.policyRevision,
          code: 'PERMISSION_DENIED',
        }
        await this.audit.append({
          scope: ctx.scope,
          taskId: ctx.taskId,
          ...data,
          code: d.setupReason ?? data.code,
          event: 'tool.denied',
        })
        notices.push({ type: 'tool.denied', data: d.setupReason ? { ...data, reason: d.setupReason } : data })
      }
    }
    return { ids, notices, schemas, readRoots }
  }
  async plan(input: ProposedRead, query: string, origin: 'skill' | 'session' | 'unavailable', readRoot?: string) {
    if (origin === 'unavailable') return this.register(input, true)
    if (origin === 'session') {
      const { views, access } = await this.sessionAccess(input.scope, query)
      if (!access?.rootId || !views.some((t) => t.id === input.toolId)) {
        // Explain missing switches under the same policy as the failed check.
        // Count needs only search, and a known file can be read without search.
        const { disabled } = await this.access.preferences(input.scope)
        const cause = disabled.includes('files')
          ? 'files'
          : input.toolId !== 'files.count' && disabled.includes('files.read')
            ? 'files.read'
            : input.toolId !== 'files.read' && disabled.includes('files.search')
              ? 'files.search'
              : undefined
        throw Error('PERMISSION_DENIED', { cause })
      }
      const sources = access.sources
      if (
        sources &&
        [input.params.relativePath, input.params.path, input.params.after].some(
          (p) =>
            typeof p === 'string' &&
            p &&
            p !== '.' &&
            !sources.some((s) => p.startsWith(s.prefix) && p.length > s.prefix.length),
        )
      )
        return this.register(input, true)
      if (input.toolId === 'files.write') return this.planWrite(input, access.rootId)
      const mapped = fileArguments(input.toolId, input.params, access.rootId)
      if (!mapped) return this.register(input, true)
      const selection = input.toolId === 'files.read' ? await this.access.fileScope(input.scope) : undefined
      return this.register({
        ...input,
        ...mapped,
        sessionFile: {
          id: input.toolId,
          ...(selection ? { scopeVersion: selection.version } : {}),
          args: input.params as Record<string, string | number>,
        },
      })
    }
    // Explicit reads and reports use the binding offered to this turn, rechecked by register.
    if (readRoot) {
      if (Object.hasOwn(input.params, 'rootId')) return this.register(input, true)
      input = { ...input, params: { ...input.params, rootId: readRoot } }
    }
    // 未选择会话目录时仍只接受本轮明确的文件名或宿主检索。
    return this.register(
      input,
      searchTool(input.toolId) ||
        (deviceTool(input.toolId) && input.params.relativePath !== filePath(input.toolId, query)),
    )
  }
  private async planWrite(input: ProposedRead, rootId: string) {
    const args = writeArguments(input.params)
    if (!args) return this.register(input, true)
    const { relativePath, mode, content } = args
    const previous = await this.checkedResults(input)
    const lastWrite = previous.findLastIndex(
      (r) => r.toolId === 'files.write' && r.params.relativePath === relativePath,
    )
    if (lastWrite >= 0 && (!this.project || mode === 'create')) return this.register(input, true)
    const read = previous
      .slice(lastWrite + 1)
      .findLast((r) => r.sessionFile && r.toolId === 'files.read' && r.params.relativePath === relativePath)
    if (mode !== 'create' && !read) return this.register(input, true)
    const before: string | null = mode === 'create' ? null : JSON.parse(read!.content).text
    if (!fitsWriteBudget(content, mode === 'append' ? before! : '')) return this.register(input, true)
    const after = mode === 'append' ? before + content : content
    if (before === after || after.startsWith('%PDF-')) return this.register(input, true)
    const params = {
      rootId,
      relativePath,
      mode,
      expected: before === null ? null : digestText(before),
      digest: digestText(after),
    }
    const writePlan = {
      ...protect(this.receiptKey, 'write:' + input.stepId, JSON.stringify({ mode, before, after })),
      expiresAt: Date.now() + 300000,
    }
    const selection = await this.access.fileScope(input.scope)
    return this.register({
      ...input,
      params,
      writePlan,
      sessionFile: {
        id: input.toolId,
        ...(selection && { scopeVersion: selection.version }),
        args: { relativePath, mode },
      },
    })
  }
  private preview(call: ReadCall) {
    if (!call.writePlan) throw Error('RECEIPT_UNAVAILABLE')
    const preview = JSON.parse(unprotect(this.receiptKey, 'write:' + call.stepId, call.writePlan)) as FileWritePreview
    if (
      preview.mode !== call.params.mode ||
      digestText(preview.after) !== call.params.digest ||
      (preview.before === null ? null : digestText(preview.before)) !== call.params.expected
    )
      throw Error('STALE_REVISION')
    return preview
  }
  async writePreview(scope: Scope, card: PermissionCard) {
    if (!card.scriptRequest && card.toolId !== 'files.write') return card
    const call = await this.reads.pending(scope)
    if (!call || call.callId !== card.callId || Date.now() >= card.expiresAt) return card
    const check = await this.guard(call)
    if (check.code !== 'PERMISSION_REQUIRED' || check.policyRevision !== card.policyRevision) return card
    try {
      if (card.scriptRequest) {
        const active = await this.catalog.load({ assistant: scope, skillId: call.skillId })
        if (!active.ok || active.skill.version !== call.version) return card
        const impl = active.skill.tools.find((t) => t.id === card.toolId)?.implementation
        if (impl?.kind !== 'codex') return card
        return { ...card, scriptPreview: { path: impl.path, source: impl.source, version: call.version } }
      }
      return { ...card, writePreview: this.preview(call) }
    } catch {
      // A missing receipt key must not prevent dismissal of an unreadable proposal.
      return card
    }
  }
  private async register(input: Dispatch, invalid = false, selected?: ReadSpec['selected']) {
    const callId = randomUUID()
    const checked = invalid
      ? ({ code: 'INVALID_INPUT', policyRevision: 0 } as const)
      : await this.guard({ ...input, callId })
    // Additional proposals without independent approval are not dispatched.
    // The model can propose them again after the first receipt.
    if (input.slot && checked.code !== 'OK') return { taskId: input.taskId, stepId: input.stepId, notices: [] }
    const valid = checked.code === 'OK' || checked.code === 'PERMISSION_REQUIRED'
    const { scope, taskId, revision, stepId, seq, epoch, skillId, version } = input
    const spec: ReadSpec = {
      ...(input.slot !== undefined && { slot: input.slot }),
      ...(!valid && fileDisplay(input.toolId) ? { toolVersion: '1.0.0' } : {}),
      ...(valid && input.binding ? { binding: input.binding } : {}),
      ...(valid && input.writePlan ? { writePlan: input.writePlan } : {}),
      ...(valid && input.sessionFile ? { sessionFile: input.sessionFile } : {}),
      ...(selected ? { selected } : {}),
      ...(valid
        ? {
            toolVersion: checked.toolVersion,
            ...(checked.localTool
              ? { localTool: checked.localTool, parameterCount: Object.keys(input.params).length }
              : {}),
            ...(checked.shellMode ? { shellMode: checked.shellMode } : {}),
            ...(checked.managedShell ? { managedShell: true } : {}),
            ...(checked.shellLabel ? { shellLabel: checked.shellLabel } : {}),
            ...(checked.shellScope !== undefined ? { shellScope: checked.shellScope } : {}),
            ...(checked.isolatedExtension ? { isolatedExtension: true } : {}),
            ...(checked.endpoint ? { endpoint: checked.endpoint } : {}),
          }
        : {}),
      scope,
      taskId,
      revision,
      stepId,
      seq,
      epoch,
      skillId,
      version,
      callId,
      recipient: this.route(scope).recipient,
      policyRevision: checked.policyRevision,
      toolId: /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,30}$/.test(input.toolId) ? input.toolId : 'unknown',
      params: valid ? input.params : {},
      providerCallId: valid ? input.providerCallId : '',
    }
    const call = await this.reads.register(spec)
    const start = notice(call, 'tool.call')
    if (checked.code === 'PERMISSION_REQUIRED') {
      const permission = await this.access.request(
        scope,
        call.toolId,
        call,
        call.revision + 1,
        call.policyRevision,
        checked.purpose,
      )
      return { ...update(call, start), permission }
    }
    if (checked.code !== 'OK') {
      const result = await this.finish(call, { code: checked.code }, true)
      result.notices.unshift(start)
      return result
    }
    await this.auditEvent(call, 'tool.allowed', 'OK')
    return update(call, start)
  }
  private async discovery(scope: Scope, taskId: string, callId: string, expectedPolicy?: number) {
    const row = await this.reads.detail(scope, callId)
    if (
      !row ||
      row.spec.sessionFile ||
      !searchTool(row.spec.toolId) ||
      row.spec.taskId !== taskId ||
      row.spec.recipient !== this.route(scope).recipient ||
      row.code !== 'OK' ||
      !row.result?.sealed
    )
      return null
    const check = await this.guard(row.spec)
    if (check.code !== 'OK' || check.policyRevision !== (expectedPolicy ?? row.spec.policyRevision)) return null
    try {
      const choices = JSON.parse(unprotect(this.receiptKey, callId, row.result)) as FileChoices
      return { choices, sources: check.sources, spec: row.spec, attempt: row.attempts.length }
    } catch {
      // 旧密钥丢失时允许用户重新检索，不让整段对话无法加载。
      return null
    }
  }
  async selection(ctx: ToolContext, callId: string, expectedPolicy: number) {
    const found = await this.discovery(ctx.scope, ctx.taskId, callId, expectedPolicy)
    if (
      !found?.choices.canRead ||
      found.choices.truncated ||
      found.spec.seq !== ctx.seq ||
      found.spec.epoch !== ctx.epoch
    )
      throw Error('SEARCH_EXPIRED')
    // 按本次检索的原始编号续读。只采用同一请求、同一目录中已成功且仍获授权的选读回执。
    const read = (await this.checkedResults(ctx)).map((r) => {
      const path = r.params.relativePath
      if (
        !r.selected ||
        r.params.rootId !== found.spec.params.rootId ||
        typeof path !== 'string' ||
        !found.choices.files.some((file) => file.path === path)
      )
        throw Error('SEARCH_EXPIRED')
      const { text } = JSON.parse(r.content) as { text: string }
      return { callId: r.callId, attempt: r.attempt, path, text, ...r.selected }
    })
    const seen = new Set(read.map((r) => r.path))
    const files = found.choices.files.flatMap((file, index) =>
      readable(file) && !seen.has(file.path) ? [{ ...file, index }] : [],
    )
    if (!files.length) throw Error('SEARCH_EXPIRED')
    await this.markSources(
      ctx.scope,
      expectedPolicy,
      found.spec,
      found.sources,
      files.map((f) => f.path),
    )
    return { files, read, attempt: found.attempt }
  }
  private async markSources(
    scope: Scope,
    revision: number,
    spec: ReadSpec,
    sources: AccessDecision['sources'],
    paths: string[],
  ) {
    const roots = new Set<string>()
    for (const path of paths) {
      const source = sources?.find((d) => path.startsWith(d.prefix))
      // 未指定前缀的直接读取由设备核对唯一性，无法确定来源时保守记录全部候选根。
      if (source) roots.add(source.rootId)
      else if (sources) for (const item of sources) roots.add(item.rootId)
      else roots.add(String(spec.params.rootId))
    }
    await this.access.localData(scope, revision, [...roots])
  }
  async candidates(scope: Scope, taskId: string, callId: string) {
    return (await this.discovery(scope, taskId, callId))?.choices ?? null
  }
  async choose(
    scope: Scope,
    taskId: string,
    callId: string,
    index: number,
    revision: number,
    stepId: string,
    expectedPolicy?: number,
  ) {
    const found = await this.discovery(scope, taskId, callId, expectedPolicy)
    const path = found?.choices.files[index]?.path
    if (!found || !found.choices.canRead || !path || !readable(found.choices.files[index]!))
      throw Error('STALE_REVISION')
    const { skillId, version, seq, epoch, params } = found.spec
    const line = found.choices.files[index]!.line
    return this.register(
      {
        scope,
        taskId,
        skillId,
        version,
        seq,
        epoch,
        revision,
        stepId,
        toolId: found.spec.toolId === 'files.search' ? 'files.read' : 'reports.read',
        providerCallId: 'read_' + randomUUID(),
        params: { rootId: params.rootId, relativePath: path },
      },
      false,
      expectedPolicy === undefined ? undefined : line ? { line } : {},
    )
  }
  async review(scope: Scope, card: PermissionCard, choice: PermissionChoice, revision: number, inherited = false) {
    const call = await this.reads.pending(scope)
    if (
      !call ||
      call.state !== 'ready' ||
      call.attempt !== 0 ||
      call.callId !== card.callId ||
      call.toolId !== card.toolId ||
      call.revision + 1 !== card.revision ||
      call.recipient !== this.route(scope).recipient
    )
      throw Error('STALE_REVISION')
    // 停用插件后仍可拒绝原卡片。批准必须复核当前技能、参数和权限。
    if (choice !== 'deny') {
      if (call.toolId === 'files.write') this.preview(call)
      const check = await this.guard(call)
      if (check.code !== 'PERMISSION_REQUIRED' || check.policyRevision !== card.policyRevision)
        throw Error('STALE_REVISION')
    }
    const policyRevision = await this.access.review(scope, card, call, choice, inherited)
    if (choice === 'deny') return this.finish(call, { code: 'PERMISSION_DENIED' }, true)
    await this.reads.advance(call, revision, policyRevision)
    await this.auditEvent({ ...call, policyRevision }, 'tool.allowed', 'OK')
    return { ...update(call), approvedRevision: policyRevision }
  }
  async resumeDevice(scope: Scope, taskId: string, revision: number) {
    const calls = await this.reads.pendingAll(scope)
    if (!calls.length) throw Error('STALE_REVISION')
    for (const call of calls) {
      if (
        call.taskId !== taskId ||
        call.state !== 'ready' ||
        !deviceTool(call.toolId) ||
        call.revision + 2 !== revision
      )
        throw Error('STALE_REVISION')
      await this.reads.advance(call, revision, call.policyRevision)
    }
  }
  redact(scope: Scope, taskId: string) {
    return this.reads.redact(scope, taskId)
  }
  acknowledge(ticket: Ticket) {
    if (ticket.device) this.device.acknowledge(ticket.callId, ticket.attempt)
  }
  private async closePending(scope: Scope, result: ToolUpdate, code: string) {
    for (const call of await this.reads.pendingAll(scope)) {
      const closed = await this.finish(call, { code }, code === 'AUDIT_FAILED')
      result.notices.push(...closed.notices)
    }
    return result
  }
  async blockOnAuditFailure(scope: Scope) {
    const call = await this.reads.pending(scope)
    if (!call) return null
    return this.closePending(scope, await this.finish(call, { code: 'AUDIT_FAILED' }, true), 'AUDIT_FAILED')
  }
  async next(scope: Scope, epoch: number, stop = false): Promise<NextRead | null> {
    const calls = await this.reads.pendingAll(scope)
    const first = calls[0]
    if (!first) return null
    if (calls.length === 1) return this.nextOne(first, epoch, stop)
    const batch: NextRead = update(first)
    // Claim at most four independent reads. Recover old running attempts
    // before dispatching another wave, including after a process restart.
    for (const call of calls.slice(0, 4)) {
      const part = await this.nextOne(call, epoch, stop)
      batch.notices.push(...part.notices)
      if (part.final) return this.closePending(scope, { ...batch, final: part.final }, 'CANCELLED')
      if (part.tickets) (batch.tickets ??= []).push(...part.tickets)
      if (part.wait) batch.wait = Math.min(batch.wait ?? part.wait, part.wait)
      if (part.offline) batch.offline = true
    }
    if (batch.tickets) {
      delete batch.wait
      delete batch.offline
    }
    return batch
  }
  private async nextOne(call: ReadCall, epoch: number, stop: boolean): Promise<NextRead> {
    const { scope } = call
    // A claimed write may have reached disk even if the user stops or the process restarts.
    if (call.toolId === 'files.write' && call.state === 'running') return this.finish(call, { code: 'WRITE_UNCERTAIN' })
    if (stop || call.epoch !== epoch) return this.finish(call, { code: 'CANCELLED' })
    if (call.toolId === 'files.write' && (!call.writePlan || Date.now() >= call.writePlan.expiresAt))
      return this.finish(call, { code: 'PERMISSION_EXPIRED' }, true)
    if (call.recipient !== this.route(scope).recipient) return this.finish(call, { code: 'PROFILE_CHANGED' }, true)
    const check = await this.guard(call)
    if (check.code !== 'OK' || check.policyRevision !== call.policyRevision)
      return this.finish(call, { code: check.code === 'OK' ? 'PERMISSION_DENIED' : check.code }, true)
    // 单实例服务恢复：旧进程的只读处理器已退出，保留消耗的尝试次数。
    if (call.state === 'running') return this.finish(call, { code: 'INTERRUPTED' })
    const wait = call.due - Date.now()
    if (wait > 0) return { ...update(call), wait }
    if (deviceTool(call.toolId) && !this.device.ready(call.policyRevision)) return { ...update(call), offline: true }
    const claimed = await this.reads.claim(call)
    if (check.grantId && call.shellMode)
      await this.access.usedGrant?.(check.grantId, scope.assistantId, check.policyRevision)
    await this.auditEvent(claimed, 'tool.dispatched', 'OK')
    return {
      ...update(claimed, notice(claimed, 'tool.attempt')),
      tickets: [
        {
          device: deviceTool(claimed.toolId),
          ...(searchTool(claimed.toolId) ? { searchSeq: claimed.seq } : {}),
          callId: claimed.callId,
          attempt: claimed.attempt,
          dispatchedAt: Date.now(),
        },
      ],
    }
  }
  private async active(scope: Scope, ticket: Ticket) {
    const call = await this.reads.pending(scope, ticket.callId)
    return call?.state === 'running' && call.callId === ticket.callId && call.attempt === ticket.attempt ? call : null
  }
  async execute(scope: Scope, ticket: Ticket, signal: AbortSignal, onAccepted: () => Promise<void>): Promise<Receipt> {
    this.db.forbidTransaction('tools.execute')
    const call = await this.db.transaction(() => this.active(scope, ticket))
    if (!call) return { code: 'CANCELLED' }
    const check = await this.guard(call)
    if (
      check.code !== 'OK' ||
      call.recipient !== this.route(scope).recipient ||
      check.policyRevision !== call.policyRevision
    )
      return { code: 'PERMISSION_DENIED' }
    if (deviceTool(call.toolId)) {
      const preview = call.toolId === 'files.write' ? this.preview(call) : undefined
      const dispatchTimeoutMs = call.writePlan
        ? Math.min(call.policy.dispatchTimeoutMs, call.writePlan.expiresAt - ticket.dispatchedAt)
        : call.policy.dispatchTimeoutMs
      if (preview && ticket.dispatchedAt + dispatchTimeoutMs <= Date.now()) return { code: 'PERMISSION_EXPIRED' }
      const result = await this.device.read(
        {
          ...ticket,
          tool: call.toolId,
          ...(preview
            ? { write: { mode: preview.mode, expected: call.params.expected as string | null, text: preview.after } }
            : {}),
          userId: scope.userId,
          assistantId: scope.assistantId,
          taskId: call.taskId,
          revision: call.policyRevision,
          rootId: String(call.params.rootId),
          ...(check.directory ? { directory: check.directory, conversationId: scope.conversationId } : {}),
          ...(check.additional ? { additional: check.additional } : {}),
          relativePath: searchTool(call.toolId) ? '' : String(call.params.relativePath),
          ...(searchTool(call.toolId) ? { filter: call.params.filter as ReportFilter | FileFilter } : {}),
          dispatchTimeoutMs,
          executionTimeoutMs: call.policy.executionTimeoutMs,
        },
        signal,
        onAccepted,
      )
      if (
        call.toolId === 'files.write' &&
        ['TIMEOUT', 'NETWORK', 'INTERRUPTED', 'CANCELLED', 'UNAVAILABLE'].includes(result.code)
      )
        return { code: 'WRITE_UNCERTAIN' }
      if (result.code === 'OK' && !check.handler.output(result.data)) return { code: 'INVALID_OUTPUT' }
      return result
    }
    return execute(check.handler, call.params, call.policy, signal, ticket.dispatchedAt, check.files)
  }
  async recordBatch(scope: Scope, results: { ticket: Ticket; outcome: Receipt }[], epoch: number, query?: string) {
    let batch: ToolUpdate | undefined
    for (const { ticket, outcome } of results) {
      const part = await this.record(scope, ticket, outcome, epoch, query)
      if (!part) {
        if (batch) throw Error('STALE_ATTEMPT')
        return null
      }
      if (!batch) batch = part
      else {
        batch.notices.push(...part.notices)
        if (part.final && (!batch.final || batch.final === 'OK')) batch.final = part.final
      }
    }
    if (!batch) return null
    if (batch.final && batch.final !== 'OK') return this.closePending(scope, batch, 'CANCELLED')
    if (await this.reads.pending(scope)) delete batch.final
    return batch
  }
  private async record(scope: Scope, ticket: Ticket, outcome: Receipt, epoch: number, query?: string) {
    const call = await this.active(scope, ticket)
    if (!call) return null
    if (call.toolId === 'files.write') {
      if (this.project && outcome.code === 'OK' && call.sessionFile && call.writePlan) {
        const files = await this.access.fileScope(scope)
        if (
          files?.state === 'selected' &&
          files.directories?.length === 1 &&
          files.version === call.sessionFile.scopeVersion
        )
          await this.project.add(scope.conversationId, files.version, call.taskId, call.recipient, {
            kind: 'write',
            callId: call.callId,
            name: String(call.params.relativePath),
            preview: this.preview(call),
          })
      }
      return this.finish(call, outcome, outcome.code === 'PERMISSION_DENIED')
    }
    if (epoch !== call.epoch && outcome.code !== 'OK') return this.finish(call, { code: 'CANCELLED' })
    if (deviceTool(call.toolId) && outcome.code === 'OK') {
      if (epoch !== call.epoch) return this.finish(call, { code: 'CANCELLED' })
      const check = await this.guard(call)
      if (check.code !== 'OK' || check.policyRevision !== call.policyRevision)
        return this.finish(call, { code: 'PERMISSION_DENIED' }, true)
      if (searchTool(call.toolId)) {
        if (!query || !outcome.data || !check.handler.output(outcome.data))
          return this.finish(call, { code: 'INVALID_OUTPUT' })
        const files = outcome.data.files as FileCandidate[]
        const { sources } = check
        if (
          sources &&
          files.some(
            (file) => !sources.some((d) => file.path.startsWith(d.prefix) && file.path.length > d.prefix.length),
          )
        )
          return this.finish(call, { code: 'INVALID_OUTPUT' })
        const truncated = outcome.data.truncated === true
        const generic = call.toolId === 'files.search'
        const filter = call.params.filter as FileFilter
        const directories =
          typeof outcome.data.directories === 'number' ? { directories: outcome.data.directories } : {}
        if (call.sessionFile) {
          if (filter.mode === 'list') {
            // Bind the cursor and every returned item to the requested level.
            const bases = filter.path ? [filter.path + '/'] : (sources?.map((d) => d.prefix) ?? [''])
            if (
              files.some((file, index) => {
                const previous = index ? files[index - 1]!.path : filter.after
                return (
                  (previous && Buffer.compare(Buffer.from(previous), Buffer.from(file.path)) >= 0) ||
                  !bases.some((base) => file.path.startsWith(base) && !file.path.slice(base.length).includes('/'))
                )
              })
            )
              return this.finish(call, { code: 'INVALID_OUTPUT' })
          }
          if (filter.mode === 'count' && (files.length || typeof outcome.data.count !== 'number'))
            return this.finish(call, { code: 'INVALID_OUTPUT' })
          await this.markSources(
            scope,
            call.policyRevision,
            call,
            check.sources,
            files.length ? files.map((f) => f.path) : [''],
          )
          const sealed = protect(this.receiptKey, call.callId, JSON.stringify(outcome.data))
          return this.finish(call, {
            code: 'OK',
            data: {
              sealed: sealed.sealed,
              count: filter.mode === 'count' ? outcome.data.count : files.length,
              countOnly: filter.mode === 'count',
              truncated,
              hasNext: !!outcome.data.next,
              ...(filter.mode === 'stat' && files[0]
                ? {
                    kind: files[0].kind,
                    modified: files[0].modified,
                    ...(files[0].kind === 'file' ? { bytes: files[0].size } : {}),
                  }
                : {}),
              ...directories,
            },
          })
        }
        if (generic && filter.mode === 'count') {
          const count = outcome.data.count
          if (files.length || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
            return this.finish(call, { code: 'INVALID_OUTPUT' })
          const what = filter.extension ? ' .' + filter.extension + ' 文件' : '普通文件'
          const summary = truncated
            ? '已统计到 ' + count + ' 个' + what + '，部分目录未扫完，无法确认总数。'
            : '共有 ' + count + ' 个' + what + '。'
          const update = await this.finish(call, {
            code: 'OK',
            data: { count, truncated, countOnly: true, ...directories },
          })
          return {
            ...update,
            countAnswer:
              '当前会话授权目录及子目录中，' + summary + '已排除隐藏项、链接和排除规则命中的文件，重叠目录只统计一次。',
          }
        }
        const { auto, select, ...match } = generic
          ? {
              files: files.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path, 'zh-CN')),
              unmatched: !files.length && !!(filter.keyword || filter.extension),
              truncated,
              auto: false,
              select: wantsFileSelection(query, filter),
            }
          : matchReports(query, files, truncated)
        const canRead =
          !generic ||
          (check.canReadFiles &&
            (
              await this.access.check({
                scope,
                operation: 'tool_read',
                profileId: this.route(scope).profileId,
                toolId: 'files.read',
                permission: 'file.read',
                target: 'device',
              })
            ).decision === 'allow')
        const { callId, toolId } = call
        const choices: FileChoices = {
          callId,
          toolId,
          canRead,
          ...match,
          files: match.files.map((file) => (pathOnly(file) ? { ...file, pathOnly: true } : file)),
        }
        const sealed = protect(this.receiptKey, callId, JSON.stringify(choices))
        const data = { sealed: sealed.sealed, count: match.files.length, truncated: match.truncated }
        const result = await this.finish(call, { code: 'OK', data })
        return {
          ...result,
          search: {
            callId,
            auto,
            select: select && canRead && !truncated && match.files.some(readable),
            policyRevision: call.policyRevision,
          },
        }
      }
      if (typeof outcome.data?.text !== 'string') return this.finish(call, { code: 'INVALID_OUTPUT' })
      await this.markSources(scope, call.policyRevision, call, check.sources, [String(call.params.relativePath)])
      outcome = { ...outcome, data: protect(this.receiptKey, call.callId, outcome.data.text) }
    }
    if ((call.localTool || call.toolId === 'skill.reference') && outcome.code === 'OK') {
      if (epoch !== call.epoch) return this.finish(call, { code: 'CANCELLED' })
      const check = await this.guard(call)
      if (check.code !== 'OK' || check.policyRevision !== call.policyRevision)
        return this.finish(call, { code: 'PERMISSION_DENIED' }, true)
      if (!outcome.data || !check.handler.output(outcome.data)) return this.finish(call, { code: 'INVALID_OUTPUT' })
      if (call.shellScope !== undefined) {
        const files = await this.access.fileScope(scope)
        if (!files?.root || files.version !== call.shellScope)
          return this.finish(call, { code: 'PERMISSION_DENIED' }, true)
        await this.access.localData(scope, call.policyRevision, [files.root.id])
        if (this.project && call.shellMode) {
          const { stdout, stderr, exitCode, truncated, timedOut } = outcome.data
          await this.project.add(scope.conversationId, files.version, call.taskId, call.recipient, {
            kind: 'shellLog',
            exitCode: Number(exitCode),
            timedOut: timedOut === true,
            truncated: truncated === true,
            output: 'stdout\n' + String(stdout) + '\n\nstderr\n' + String(stderr),
          })
        }
        const preview = (outcome.data as { [scratchPreview]?: import('@aria/contracts').ScratchPreview })[
          scratchPreview
        ]
        if (this.project && call.shellMode === 'scratch') {
          const valid = outcome.data.exitCode === 0 && !outcome.data.timedOut ? preview : undefined
          await this.project.add(scope.conversationId, files.version, call.taskId, call.recipient, {
            kind: 'batch',
            applied: false,
            expires: Date.now() + 300000,
            changes: valid?.changes ?? [],
            skipped: valid?.skipped ?? 0,
          })
        }
      }
      const summary = call.shellMode
        ? {
            exitCode: outcome.data.exitCode,
            truncated: outcome.data.truncated,
            timedOut: outcome.data.timedOut === true,
            ...(typeof outcome.data.reused === 'boolean' ? { reused: outcome.data.reused } : {}),
            stdoutBytes: Buffer.byteLength(String(outcome.data.stdout)),
            stderrBytes: Buffer.byteLength(String(outcome.data.stderr)),
          }
        : {}
      outcome = {
        code: 'OK',
        data: { ...protect(this.receiptKey, call.callId, JSON.stringify(outcome.data)), ...summary },
      }
    }
    return this.finish(call, outcome, outcome.code === 'PERMISSION_DENIED')
  }
  private async finish(call: ReadCall, outcome: Receipt, denied = false): Promise<ToolUpdate> {
    const { delay } = await this.reads.settle(call, outcome)
    const { code, phase } = outcome
    const info = { code, ...(phase ? { phase } : {}) }
    if (delay !== null) {
      await this.auditEvent(call, 'tool.retry', code)
      return update(call, notice(call, 'tool.retry', { ...info, delayMs: delay }))
    }
    const status = code === 'OK' ? 'succeeded' : code === 'CANCELLED' ? 'cancelled' : 'failed'
    if (code === 'AUDIT_FAILED') {
      // 即使审计存储本身不可用，也必须停止派发并关闭调用。
      const sql = this.db.requireTransaction('tools.reject')
      await sql.query('SAVEPOINT audit_rejection')
      try {
        await this.auditEvent(call, 'tool.denied', code)
      } catch {
        await sql.query('ROLLBACK TO SAVEPOINT audit_rejection')
        console.error('AUDIT_REJECTION_NOT_SAVED')
      }
      await sql.query('RELEASE SAVEPOINT audit_rejection')
    } else await this.auditEvent(call, denied ? 'tool.denied' : `tool.${status}`, code)
    const data = outcome.data
    // A valid receipt can still report a failed command. Never put shell output in the timeline.
    const shell =
      call.shellMode && typeof data?.exitCode === 'number'
        ? {
            exitCode: data.exitCode,
            summary:
              (data.timedOut ? '已超时 · ' : data.exitCode === 0 ? '已完成 · ' : '命令失败 · ') +
              '退出码 ' +
              data.exitCode +
              (data.exitCode === 127
                ? ' · 未找到命令，请核对项目运行环境与 PATH'
                : data.exitCode === 126
                  ? ' · 请核对可执行权限和工具链'
                  : data.timedOut
                    ? ' · 请检查是否需要交互或调整项目超时'
                    : '') +
              (data.truncated ? ' · 输出已截断' : ''),
          }
        : undefined
    const summary =
      data && call.toolId === 'skill.reference'
        ? '已读取技能参考资料 · ' + String(call.params.path)
        : !data
          ? undefined
          : call.toolId === 'files.write'
            ? '已写入 ' + String(data.bytes) + ' 字节'
            : searchTool(call.toolId)
              ? data.countOnly
                ? (data.truncated ? '已统计 ' : '共 ') +
                  String(data.count) +
                  ' 个文件' +
                  (typeof data.directories === 'number' ? '、' + data.directories + ' 个子目录' : '') +
                  (data.truncated ? '（统计不完整）' : '')
                : call.sessionFile?.id === 'files.list'
                  ? '本页 ' +
                    String(data.count) +
                    ' 项' +
                    (data.hasNext ? '，还有下一页' : data.truncated ? '（部分结果）' : '')
                  : call.sessionFile?.id === 'files.stat'
                    ? '已获取属性'
                    : '找到 ' + String(data.count) + ' 份候选' + (data.truncated ? '（部分结果）' : '')
              : call.toolId === 'clock.now'
                ? String(data.time)
                : call.toolId === 'weather.query'
                  ? String(data.temperature) + ' °C · ' + String(data.condition) + ' · Open-Meteo'
                  : undefined
    return {
      ...update(call, notice(call, 'tool.result', { ...info, status, ...(summary ? { summary } : {}), ...shell })),
      final: code,
    }
  }
  fileReceipts(scope: Scope) {
    return this.reads.fileReceipts(scope)
  }
  // 历史回执仅投影已知工具的展示字段，不向前端返回原始派发记录。
  async detail(scope: Scope, callId: string): Promise<import('@aria/contracts').ToolCallDetail> {
    const row = await this.reads.detail(scope, callId)
    if (!row) throw Error('NOT_FOUND')
    const { spec, state, code, attempts, policy } = row
    const { toolId, skillId, policyRevision } = spec
    const version = spec.toolVersion ?? spec.version
    const known = version === '1.0.0' && (toolId === 'clock.now' || toolId === 'weather.query')
    const fileRead =
      (toolId === 'reports.read' && ['1.0.0', '1.1.0'].includes(version)) ||
      (toolId === 'files.read' && version === '1.0.0')
    const filter = spec.params.filter as ReportFilter | undefined
    const fileFilter = spec.params.filter as FileFilter | undefined
    const params =
      toolId === 'skill.reference' && !spec.localTool && typeof spec.params.path === 'string'
        ? { path: spec.params.path, page: Number(spec.params.page ?? 1) }
        : toolId === 'files.search' && fileFilter
          ? {
              scope: '授权目录及子目录',
              mode:
                fileFilter.mode === 'count'
                  ? '统计文件数量（不读取正文）'
                  : fileFilter.mode === 'name'
                    ? '相对路径'
                    : '相对路径与文本内容',
              ...(fileFilter.extension ? { extension: fileFilter.extension } : {}),
              ...(fileFilter.keyword ? { keyword: fileFilter.keyword } : {}),
            }
          : toolId === 'reports.search' && filter
            ? {
                scope: '授权目录及子目录 · .md',
                ...(filter.keyword ? { keyword: filter.keyword } : {}),
                ...(filter.week ? { week: filter.week } : {}),
                ...(filter.year ? { year: filter.year } : {}),
                ...(filter.allowUndated ? { undated: '含未注明年份的文件' } : {}),
              }
            : fileRead && typeof spec.params.relativePath === 'string'
              ? { relativePath: spec.params.relativePath }
              : known && typeof spec.params.city === 'string'
                ? { city: spec.params.city }
                : null
    let result: Record<string, string | number> | null = null
    if (searchTool(toolId) && code === 'OK' && typeof row.result?.count === 'number')
      result = {
        count: row.result.count,
        range: row.result.truncated
          ? '部分结果'
          : row.result.hasNext
            ? '还有下一页'
            : spec.sessionFile?.id === 'files.list'
              ? '最后一页'
              : '完整',
        ...(typeof row.result.directories === 'number' ? { directories: row.result.directories } : {}),
      }
    if (spec.sessionFile?.id === 'files.stat' && code === 'OK' && typeof row.result?.modified === 'number') {
      result = {
        kind: row.result.kind === 'directory' ? '目录' : '文件',
        modified: new Date(row.result.modified).toISOString(),
        ...(typeof row.result.bytes === 'number' ? { bytes: row.result.bytes } : {}),
      }
    }
    if (toolId === 'files.write' && code === 'OK' && typeof row.result?.bytes === 'number')
      result = { bytes: row.result.bytes, sha256: String(row.result.digest) }
    if ((spec.localTool || toolId === 'skill.reference') && code === 'OK' && typeof row.result?.bytes === 'number')
      result = { bytes: row.result.bytes }
    if (fileRead && code === 'OK' && typeof row.result?.bytes === 'number') result = { bytes: row.result.bytes }
    if (known && code === 'OK' && row.result) {
      result = {}
      const fields = toolId === 'clock.now' ? ['city', 'time', 'zone'] : ['city', 'time', 'temperature', 'condition']
      for (const field of fields) {
        const value = row.result[field]
        if (typeof value === 'string' || typeof value === 'number') result[field] = value
      }
    }
    if (spec.shellMode && code === 'OK' && typeof row.result?.exitCode === 'number') {
      result = {
        退出码: row.result.exitCode,
        ...(row.result.timedOut ? { 超时: '是' } : {}),
        ...(typeof row.result.reused === 'boolean' ? { 临时副本: row.result.reused ? '沿用' : '新建' } : {}),
        标准输出字节: Number(row.result.stdoutBytes),
        错误输出字节: Number(row.result.stderrBytes),
        截断: row.result.truncated ? '是' : '否',
      }
    }
    const status =
      state === 'running'
        ? 'running'
        : state === 'ready'
          ? attempts.length
            ? 'retrying'
            : 'pending'
          : spec.shellMode && typeof row.result?.exitCode === 'number' && row.result.exitCode !== 0
            ? 'failed'
            : code === 'OK'
              ? 'succeeded'
              : code === 'CANCELLED'
                ? 'cancelled'
                : 'failed'
    return {
      callId,
      toolId: spec.sessionFile?.id ?? toolId,
      skillId,
      version,
      target: deviceTool(toolId) || fileDisplay(toolId) ? 'device' : 'server',
      policyRevision,
      policy,
      status,
      code,
      params: spec.sessionFile
        ? { scope: '当前会话授权目录', ...spec.sessionFile.args }
        : spec.localTool
          ? {
              执行方式: spec.shellMode
                ? '本机 Shell · ' + spec.shellLabel
                : spec.localTool === 'extension'
                  ? '自定义扩展'
                  : spec.localTool === 'codex'
                    ? '隔离运行技能脚本'
                    : spec.endpoint
                      ? '外部 HTTPS 查询'
                      : '本机隔离脚本',
              ...(spec.endpoint ? { 地址: spec.endpoint } : {}),
              ...(spec.shellMode
                ? { 权限: spec.shellMode }
                : { 参数数量: spec.parameterCount ?? Object.keys(spec.params).length }),
            }
          : params,
      ...(spec.selected ? { selected: spec.selected } : {}),
      result,
      attempts,
    }
  }
  async results(ctx: ToolContext) {
    // Keep root IDs for internal receipt checks, never replay them to the model.
    return (await this.checkedResults(ctx)).map((r) =>
      !r.sessionFile && deviceTool(r.toolId) ? { ...r, params: { relativePath: r.params.relativePath } } : r,
    )
  }
  private async checkedResults(ctx: ToolContext) {
    const rows = await this.reads.results(ctx.scope, ctx.taskId, ctx.seq)
    const pairs = []
    // 每份新授权都会提升策略版本。逐份复核原授权和会话数据范围，最后一份回执须匹配当前版本。
    const latest = rows.at(-1)
    const sessionRound =
      rows.some((row) => row.sessionFile || row.localTool === 'codex') &&
      rows.every(
        (row) =>
          row.sessionFile ||
          (row.localTool === 'shell' && row.shellScope !== undefined) ||
          row.localTool === 'script' ||
          row.localTool === 'codex' ||
          row.toolId === 'skill.reference' ||
          row.toolId === 'clock.now',
      )
    for (const r of rows) {
      if (searchTool(r.toolId) && !r.sessionFile) continue
      if (r.skillId !== ctx.skillId || r.version !== ctx.version || r.recipient !== this.route(ctx.scope).recipient)
        throw Error('PROFILE_CHANGED')
      const check = await this.guard(r)
      const revision =
        latest &&
        (sessionRound ||
          (r.selected && latest.selected && latest.toolId === r.toolId) ||
          (r.localTool && latest.localTool))
          ? latest.policyRevision
          : r.policyRevision
      if (check.code !== 'OK' || revision !== check.policyRevision) throw Error('PERMISSION_DENIED')
      const data =
        r.localTool || r.toolId === 'skill.reference' || (r.sessionFile && searchTool(r.toolId))
          ? (JSON.parse(unprotect(this.receiptKey, r.callId, r.data)) as Record<string, unknown>)
          : r.toolId === 'files.write'
            ? { ...r.data, written: true }
            : deviceTool(r.toolId)
              ? { text: unprotect(this.receiptKey, r.callId, r.data) }
              : r.data
      if (!check.handler.output(data)) throw Error('INVALID_OUTPUT')
      pairs.push({
        ...(r.selected ? { selected: r.selected } : {}),
        callId: r.callId,
        attempt: r.attempt,
        ...(r.slot !== undefined && { batchId: r.stepId }),
        providerCallId: r.providerCallId,
        ...(r.toolId === 'files.read' && { fileExcerpt: true }),
        ...(r.sessionFile && { sessionFile: true }),
        toolId: r.sessionFile?.id ?? r.toolId,
        params: r.sessionFile?.args ?? r.params,
        content: JSON.stringify(
          r.sessionFile?.id === 'files.list' && check.sources
            ? { ...data, prefixes: check.sources.map((source) => source.prefix) }
            : data,
        ),
      })
    }
    return pairs
  }
}
