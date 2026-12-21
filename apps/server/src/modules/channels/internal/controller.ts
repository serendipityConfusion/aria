import { ImportPreviews } from '@aria/assistant-core/distribution/client'
import { USER_ACTIONS, type UserActions } from '@aria/assistant-core/contracts/agent'
import { Controller, Delete, Get, Post, Inject, Req, Res, Param, Body, Query, HttpCode } from '@nestjs/common'
import type { FastifyRequest, FastifyReply } from 'fastify'
import { AUDIT_READER, type AuditReader } from '@aria/assistant-core/contracts/audit'
import type { CodexPackage, SessionInfo, RuntimeSettings } from '@aria/contracts'
import { DEVICES, type DeviceManagement } from '@aria/assistant-core/contracts/devices'
import type { DeviceChange, PermissionAction } from '@aria/contracts'
import {
  PLUGIN_MANAGEMENT,
  type PluginManagement,
  IDENTITY,
  type Identity,
} from '@aria/assistant-core/contracts/access'
import {
  AGENT_COMMANDS,
  AGENT_QUERIES,
  type AgentCommands,
  type AgentQueries,
} from '@aria/assistant-core/contracts/agent'
import {
  LOCAL_MODELS,
  type LocalModels,
  MODEL_SETTINGS,
  type ModelSettings,
  MODEL_PROBE,
  type ModelProbe,
  MODEL_REQUEST_LOG,
  type ModelRequestLog,
} from '@aria/assistant-core/contracts/models'
import { isId } from '@aria/assistant-core/platform/scope'
import { stream } from './sse.js'

export const CHANNEL_SETTINGS = Symbol('channels.settings')
type Settings = {
  runtime: (assistantId: string) => Promise<RuntimeSettings>
  library?: Pick<
    import('@aria/assistant-core/distribution/client').Library,
    'panel' | 'change' | 'previewCodex' | 'installBatch'
  >
  origin: string
  modelFor: (id: string) => { model: string; profile: string; modelRouteId: string }
}
const cookie = (req: FastifyRequest) => req.headers.cookie?.match(/(?:^|;\s*)__Host-aria=([\w-]+)/)?.[1] ?? ''
function setCookie(reply: FastifyReply, id: string) {
  reply.header(
    'Set-Cookie',
    '__Host-aria=' + id + '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + (id ? 604800 : 0),
  )
}

@Controller('api')
export class ChatController {
  constructor(
    @Inject(USER_ACTIONS) private actions: UserActions,
    @Inject(PLUGIN_MANAGEMENT) private plugins: PluginManagement,
    @Inject(DEVICES) private devices: DeviceManagement,
    @Inject(IDENTITY) private auth: Identity,
    @Inject(AGENT_COMMANDS) private commands: AgentCommands,
    @Inject(AGENT_QUERIES) private queries: AgentQueries,
    @Inject(LOCAL_MODELS) private localModels: LocalModels,
    @Inject(MODEL_SETTINGS) private modelSettings: ModelSettings,
    @Inject(MODEL_PROBE) private probe: ModelProbe,
    @Inject(AUDIT_READER) private audit: AuditReader,
    @Inject(MODEL_REQUEST_LOG) private log: ModelRequestLog,
    @Inject(CHANNEL_SETTINGS) private settings: Settings,
  ) {}
  private check(req: FastifyRequest) {
    const s = this.auth.session(cookie(req))
    if (!s || req.headers.origin !== this.settings.origin) throw new Error('FORBIDDEN')
    if (req.headers['x-csrf-token'] !== s.csrf) {
      if (this.auth.mode === 'local' && req.headers['x-csrf-token']) throw new Error('LOCAL_CSRF_STALE')
      throw new Error('FORBIDDEN')
    }
  }
  private owner(req: FastifyRequest) {
    const principal = this.auth.authenticate(cookie(req))
    if (!principal) throw new Error('AUTH_FAILED')
    if (req.method !== 'GET') this.check(req)
    const assistant = (req.query as { assistant?: unknown }).assistant ?? principal.assistantId
    if (assistant !== 'main' && assistant !== 'life') throw Error('FORBIDDEN')
    return { ...principal, assistantId: assistant }
  }
  private admin(req: FastifyRequest) {
    const owner = this.owner(req)
    if (this.auth.mode === 'passkey' && !this.auth.recent(cookie(req))) throw Error('AUTH_EXPIRED')
    return owner
  }
  @Get('library')
  library(@Req() req: FastifyRequest) {
    const { assistantId } = this.owner(req)
    if (!this.settings.library) throw Error('NOT_FOUND')
    return this.settings.library.panel(assistantId)
  }
  @Post('library')
  @HttpCode(200)
  changeLibrary(@Req() req: FastifyRequest, @Body() change: import('@aria/contracts').RegistryAction) {
    const { assistantId } = this.admin(req)
    if (!this.settings.library) throw Error('NOT_FOUND')
    return this.settings.library.change(assistantId, change)
  }
  private readonly staged = new ImportPreviews()
  @Post('library/codex/preview')
  @HttpCode(200)
  async previewCodex(@Req() req: FastifyRequest, @Body() pkg: CodexPackage, @Query('batch') batch?: string) {
    const { assistantId } = this.admin(req)
    if (!this.settings.library) throw Error('NOT_FOUND')
    const preview = await this.settings.library.previewCodex(pkg)
    this.staged.add(assistantId, String(req.headers['x-csrf-token']), preview, JSON.stringify(pkg), batch)
    return preview
  }
  @Post('library/codex/confirm')
  @HttpCode(200)
  async confirmCodex(@Req() req: FastifyRequest, @Body() body: Record<string, unknown>) {
    const { assistantId } = this.admin(req)
    if (!this.settings.library) throw Error('NOT_FOUND')
    const selected = this.staged.take(assistantId, String(req.headers['x-csrf-token']), body)
    return selected
      ? this.settings.library.installBatch(assistantId, selected.items, selected.enable)
      : this.settings.library.panel(assistantId)
  }
  @Get('plugins')
  pluginsForAssistant(@Req() req: FastifyRequest) {
    return this.plugins.list(this.owner(req))
  }
  @Post('plugins')
  @HttpCode(200)
  changePlugin(@Req() req: FastifyRequest, @Body() change: import('@aria/contracts').PluginChange) {
    const principal = this.admin(req)
    if (
      !change ||
      typeof change.id !== 'string' ||
      typeof change.enabled !== 'boolean' ||
      !Number.isSafeInteger(change.revision) ||
      Object.keys(change).length !== 3
    )
      throw Error('INVALID_MESSAGE')
    return this.plugins.change(principal, change)
  }
  @Get('devices')
  deviceStatus(@Req() req: FastifyRequest) {
    return this.devices.status(this.owner(req))
  }
  @Post('devices/choose-directory')
  @HttpCode(200)
  chooseDirectory(@Req() req: FastifyRequest, @Body() body: { revision: number }) {
    const principal = this.admin(req)
    if (!body || !Number.isSafeInteger(body.revision) || Object.keys(body).length !== 1) throw Error('INVALID_MESSAGE')
    return this.devices.chooseDirectory(principal, body.revision)
  }
  @Post('devices/directories')
  @HttpCode(200)
  browse(@Req() req: FastifyRequest, @Body() body: import('@aria/contracts').DirectoryQuery) {
    return this.devices.browse(this.admin(req), body)
  }
  @Post(['conversations/:id/directory', 'conversations/directory'])
  @HttpCode(200)
  async selectDirectory(
    @Req() req: FastifyRequest,
    @Param('id') id: string | undefined,
    @Body() change: import('@aria/contracts').FileScopeChange,
  ) {
    const principal = this.admin(req)
    if (id !== undefined && !isId(id)) throw Error('INVALID_MESSAGE')
    const conversationId = await this.devices.selectDirectory(principal, change, id)
    return { conversationId }
  }
  @Post('devices/code')
  issue(@Req() req: FastifyRequest) {
    return this.devices.issue(this.admin(req))
  }
  @Post('devices/change')
  @HttpCode(204)
  change(@Req() req: FastifyRequest, @Body() body: DeviceChange) {
    const principal = this.admin(req)
    const keys: Record<string, string[]> = {
      confirm: ['fingerprint'],
      revoke: ['deviceId', 'revision'],
      permissions: ['enabled', 'revision'],
      bind: ['rootId', 'revision'],
      unbind: ['rootId', 'revision'],
      bindCalendar: ['calendarId', 'revision'],
      unbindCalendar: ['calendarId', 'revision'],
      revokeGrant: ['grantId', 'revision'],
    }
    if (!body || typeof body.kind !== 'string' || !Object.hasOwn(keys, body.kind)) throw Error('INVALID_MESSAGE')
    const fields = keys[body.kind]!
    if (
      Object.keys(body).length !== fields.length + 1 ||
      fields.some((k) => {
        const v = (body as Record<string, unknown>)[k]
        return k === 'revision' ? !Number.isSafeInteger(v) : k === 'enabled' ? typeof v !== 'boolean' : !isId(v)
      })
    )
      throw Error('INVALID_MESSAGE')
    return this.devices.change(principal, body)
  }
  @Post('assistant/leave')
  @HttpCode(204)
  leave(@Req() req: FastifyRequest) {
    return this.commands.leave(this.owner(req).assistantId)
  }
  @Post('conversations/:id/actions')
  @HttpCode(204)
  act(@Req() req: FastifyRequest, @Param('id') id: string, @Body() action: import('@aria/contracts').WriteAction) {
    return this.actions.act(this.scope(req, id), action)
  }
  @Post('conversations/:id/permission')
  @HttpCode(204)
  decide(@Req() req: FastifyRequest, @Param('id') id: string, @Body() action: PermissionAction) {
    return this.commands.decide(this.scope(req, id), action)
  }
  private scope(req: FastifyRequest, conversationId: string) {
    const principal = this.owner(req)
    if (!isId(conversationId)) throw new Error('NOT_FOUND')
    return { ...principal, conversationId }
  }
  private async info(id: string, req: FastifyRequest): Promise<SessionInfo> {
    const { registered, authenticated, csrf } = this.auth.session(id)!
    const assistantId = (req.query as { assistant?: unknown }).assistant === 'life' ? 'life' : 'main'
    const settings = authenticated ? await this.settings.runtime(assistantId) : undefined
    return {
      ...(settings ? { settings, ...this.settings.modelFor(assistantId) } : { profile: 'unconfigured', model: '' }),
      authMode: this.auth.mode,
      registered,
      authenticated,
      csrf,
    }
  }
  @Get('session')
  session(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    if (this.auth.mode === 'local') return this.info('', req)
    let id = cookie(req)
    if (!this.auth.session(id)) id = this.auth.open()
    setCookie(reply, id)
    return this.info(id, req)
  }
  @Post('auth/options')
  options(@Req() req: FastifyRequest, @Body() body: { code?: unknown }) {
    if (this.auth.mode !== 'passkey') throw new Error('NOT_FOUND')
    this.check(req)
    return this.auth.options(cookie(req), body?.code)
  }
  @Post('auth/verify')
  async verify(@Req() req: FastifyRequest, @Body() answer: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (this.auth.mode !== 'passkey') throw new Error('NOT_FOUND')
    this.check(req)
    const id = await this.auth.verify(cookie(req), answer)
    setCookie(reply, id)
    return this.info(id, req)
  }
  @Post('logout')
  logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    if (this.auth.mode !== 'passkey') throw new Error('NOT_FOUND')
    this.owner(req)
    this.auth.logout(cookie(req))
    const id = this.auth.open()
    setCookie(reply, id)
    return this.info(id, req)
  }
  @Get('models')
  listModels(@Req() req: FastifyRequest) {
    return this.modelSettings.list(this.owner(req))
  }
  @Post('models')
  @HttpCode(200)
  changeModels(@Req() req: FastifyRequest, @Body() body: import('@aria/contracts').ModelChange) {
    return this.modelSettings.change(this.admin(req), body)
  }
  @Post('models/probe')
  @HttpCode(200)
  probeModel(@Req() req: FastifyRequest, @Body() body: { id: string; revision: number }) {
    const principal = this.admin(req)
    if (!body || !isId(body.id) || !Number.isSafeInteger(body.revision) || Object.keys(body).length !== 2)
      throw Error('INVALID_MESSAGE')
    return this.modelSettings.probe(principal, body.id, body.revision)
  }
  @Post('models/test')
  @HttpCode(200)
  testModel(@Req() req: FastifyRequest, @Body() body: { target?: unknown }) {
    const principal = this.owner(req)
    if (!body || Object.keys(body).length !== 1 || (body.target !== 'main' && body.target !== 'compact'))
      throw Error('INVALID_MESSAGE')
    return this.probe.test(body.target, principal.assistantId)
  }
  @Get('conversations')
  list(@Req() req: FastifyRequest) {
    return this.queries.list(this.owner(req))
  }
  @Post('conversations')
  async create(
    @Req() req: FastifyRequest,
    @Body() body?: { model?: import('@aria/contracts').ConversationModelChange },
  ) {
    const owner = this.owner(req)
    if (body && Object.keys(body).some((k) => k !== 'model')) throw Error('INVALID_MESSAGE')
    if (body?.model !== undefined) return this.modelSettings.select(owner, body.model)
    return { conversationId: await this.commands.create(owner) }
  }
  @Post('conversations/:id/model')
  @HttpCode(200)
  async selectModel(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Body() body: import('@aria/contracts').ConversationModelChange,
  ) {
    const scope = this.scope(req, id)
    return (await this.modelSettings.select(scope, body, id)).conversationModel
  }
  @Get('conversations/:id')
  snapshot(@Req() req: FastifyRequest, @Param('id') id: string) {
    return this.queries.snapshot(this.scope(req, id))
  }
  @Post('conversations/:id/history')
  @HttpCode(204)
  organize(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.commands.organize(this.scope(req, id), body)
  }
  @Delete('conversations/:id')
  @HttpCode(204)
  remove(@Req() req: FastifyRequest, @Param('id') id: string) {
    return this.commands.remove(this.scope(req, id))
  }
  @Get('conversations/:id/tools/:callId')
  toolCall(@Req() req: FastifyRequest, @Param('id') id: string, @Param('callId') callId: string) {
    return this.queries.toolCall(this.scope(req, id), callId)
  }
  @Post('conversations/:id/messages')
  @HttpCode(202)
  submit(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Body()
    body: import('@aria/contracts').StepOptions & {
      clientMessageId: string
      text: string
      reasoningEffort?: import('@aria/contracts').ReasoningEffort
    },
  ) {
    const scope = this.scope(req, id)
    if (
      !body ||
      Object.keys(body).some(
        (k) => !['clientMessageId', 'text', 'reasoningEffort', 'stepLimit', 'continueId'].includes(k),
      )
    )
      throw new Error('INVALID_MESSAGE')
    const route = req.headers['x-aria-model']
    if (Array.isArray(route)) throw Error('INVALID_MESSAGE')
    const fileVersion = req.headers['x-aria-directory']
    if (fileVersion !== undefined && (typeof fileVersion !== 'string' || !/^\d{1,9}$/.test(fileVersion)))
      throw Error('INVALID_MESSAGE')
    return this.commands.submit(
      scope,
      body.clientMessageId,
      body.text,
      route,
      Number(fileVersion ?? 0),
      body.reasoningEffort,
      undefined,
      body,
    )
  }
  @Post('conversations/:id/local/:requestId/claim')
  @HttpCode(200)
  claimLocal(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: { routeId: string },
  ) {
    if (!body || typeof body.routeId !== 'string' || Object.keys(body).length !== 1) throw Error('INVALID_MESSAGE')
    return this.localModels.claim(this.scope(req, id), requestId, body.routeId) ?? {}
  }
  @Post('conversations/:id/local/:requestId/result')
  @HttpCode(204)
  localResult(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: import('@aria/contracts').LocalModelChunk,
  ) {
    this.localModels.deliver(this.scope(req, id), requestId, body)
  }
  @Get('conversations/:id/audit')
  auditTrail(@Req() req: FastifyRequest, @Param('id') id: string) {
    return this.audit.search(this.scope(req, id))
  }
  @Get('conversations/:id/requests')
  requests(@Req() req: FastifyRequest, @Param('id') id: string) {
    return this.log.search(this.scope(req, id))
  }
  @Get('conversations/:id/events')
  async events(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Query('after') after: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const scope = this.scope(req, id)
    const cursor = Math.max(Number(after ?? 0), Number(req.headers['last-event-id'] ?? 0))
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > 2147483647) throw new Error('CURSOR_INVALID')
    return stream(reply, this.queries, this.localModels, scope, cursor, () => !!this.auth.authenticate(cookie(req)))
  }
}
