import { accountApi, type AccountOptions } from './accounts.js'
import 'reflect-metadata'
import { WebSocketServer } from 'ws'
import { Module, type ArgumentsHost, type ExceptionFilter, HttpException } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import type { FastifyReply } from 'fastify'
import { randomBytes } from 'node:crypto'
import type { Database } from '@aria/assistant-core/platform/db'
import { AUDIT_READER } from '@aria/assistant-core/contracts/audit'
import { DEVICES } from '@aria/assistant-core/contracts/devices'
import { PLUGIN_MANAGEMENT } from '@aria/assistant-core/contracts/access'
import { AGENT_COMMANDS, AGENT_QUERIES, USER_ACTIONS } from '@aria/assistant-core/contracts/agent'
import { LOCAL_MODELS, MODEL_REQUEST_LOG, MODEL_PROBE, MODEL_SETTINGS } from '@aria/assistant-core/contracts/models'
import { CHANNEL_SETTINGS, ChatController } from '../modules/channels/internal/controller.js'
import { owner, type Runtime } from '@aria/assistant-core'

const codes = new Map(
  Object.entries({
    REGISTRY_OFFLINE: 422,
    REGISTRY_ORIGIN: 400,
    REGISTRY_SIGNATURE: 400,
    REGISTRY_REPLAY: 409,
    INVALID_PACKAGE: 400,
    INVALID_CODEX_SKILL: 400,
    PLUGIN_ALREADY_INSTALLED: 409,
    PLUGIN_PREVIEW_EXPIRED: 409,
    PLUGIN_TOO_LARGE: 413,
    RELEASE_UNAVAILABLE: 409,
    PLUGIN_IN_USE: 409,
    IMMUTABLE_VERSION: 409,
    INVALID_MODEL_CONFIG: 400,
    INVALID_REASONING_EFFORT: 400,
    INVALID_MODEL_KEY: 503,
    INVALID_ENDPOINT: 400,
    ENDPOINT_DENIED: 400,
    MODEL_KEY_REQUIRED: 400,
    DUPLICATE_MODEL_NAME: 400,
    MODEL_IN_USE: 409,
    MODEL_BUSY: 409,
    MODEL_PROTECTED: 409,
    MODEL_REQUIRED: 409,
    MODEL_UNAVAILABLE: 409,
    INVALID_PROXY_AUTH: 400,
    PROFILE_CHANGED: 409,
    MODEL_TEST_FAILED: 422,
    AUTH_FAILED: 401,
    FORBIDDEN: 403,
    LOCAL_CSRF_STALE: 403,
    NOT_FOUND: 404,
    DELETING: 409,
    WRITE_PENDING: 409,
    RATE_LIMITED: 429,
    ID_REUSED: 409,
    CURSOR_INVALID: 409,
    SKILL_UNAVAILABLE: 422,
    INVALID_MESSAGE: 400,
    RETRY_UNAVAILABLE: 409,
    ALREADY_PAIRED: 409,
    PAIR_EXPIRED: 409,
    STALE_REVISION: 409,
    DEVICE_OFFLINE: 409,
    DIRECTORY_PICK_FAILED: 409,
    DIRECTORY_PICK_TIMEOUT: 409,
    DIRECTORY_LIMIT: 409,
    DIRECTORY_OVERLAP: 409,
    DIRECTORY_CHANGED: 409,
    DEVICE_UPDATE_REQUIRED: 409,
    ROOT_CHANGED: 409,
    PERMISSIONS_DISABLED: 409,
    PERMISSION_DENIED: 403,
    AUDIT_FAILED: 503,
  }),
)
const filter: ExceptionFilter = {
  catch(error: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>()
    const code = error instanceof Error ? error.message : ''
    const status = codes.get(code) ?? (error instanceof HttpException ? error.getStatus() : 500)
    if (status >= 500) console.error('HTTP_INTERNAL_ERROR')
    void reply.code(status).send({ code: codes.has(code) ? code : status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR' })
  },
}

export async function createHttpApp(options: {
  db: Database
  runtime: Runtime
  origin: string
  library?: import('@aria/assistant-core/distribution/client').Library
  accounts?: AccountOptions
  webRoot?: string
}): Promise<{ app: NestFastifyApplication }> {
  const { db, runtime, origin, webRoot } = options
  // Shared by local tabs for this process only. Account requests have their own authentication.
  const csrf = randomBytes(32).toString('base64url')
  @Module({
    providers: [
      { provide: USER_ACTIONS, useValue: runtime.actions },
      { provide: AGENT_COMMANDS, useValue: runtime.commands },
      { provide: AGENT_QUERIES, useValue: runtime.queries },
      { provide: PLUGIN_MANAGEMENT, useValue: runtime.plugins },
      { provide: DEVICES, useValue: runtime.devices },
      { provide: AUDIT_READER, useValue: runtime.audit },
      { provide: LOCAL_MODELS, useValue: runtime.localModels },
      { provide: MODEL_SETTINGS, useValue: runtime.modelSettings },
      { provide: MODEL_PROBE, useValue: runtime.probe },
      { provide: MODEL_REQUEST_LOG, useValue: runtime.log },
    ],
    exports: [
      USER_ACTIONS,
      PLUGIN_MANAGEMENT,
      DEVICES,
      AGENT_COMMANDS,
      AGENT_QUERIES,
      MODEL_REQUEST_LOG,
      AUDIT_READER,
      MODEL_SETTINGS,
      LOCAL_MODELS,
      MODEL_PROBE,
    ],
  })
  class PortsModule {}
  @Module({
    imports: [PortsModule],
    controllers: [ChatController],
    providers: [
      {
        provide: CHANNEL_SETTINGS,
        useValue: {
          origin,
          owner,
          csrf,
          library: options.library,
          runtime: runtime.settingsFor,
          modelFor: runtime.modelFor,
        },
      },
    ],
  })
  class ChannelsModule {}
  const adapter = new FastifyAdapter({ bodyLimit: 196608, forceCloseConnections: true })
  adapter.getInstance().addHook('onRoute', (route) => {
    if (route.method === 'POST' && route.url === '/api/library/codex/preview') route.bodyLimit = 1024 * 1024
  })
  const app = await NestFactory.create<NestFastifyApplication>(ChannelsModule, adapter, {
    logger: false,
    abortOnError: false,
  })
  const devices = new WebSocketServer({ noServer: true, maxPayload: 410000, perMessageDeflate: false })
  const server: import('node:http').Server = app.getHttpServer()
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/api/device' || req.headers.origin !== undefined || devices.clients.size >= 16)
      return socket.destroy()
    devices.handleUpgrade(req, socket, head, (ws) => runtime.acceptDevice(ws))
  })
  server.once('close', () => devices.close())
  app.useGlobalFilters(filter)
  adapter.getInstance().addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    reply.header(
      'Content-Security-Policy',
      /^\/assets\/local-transport-[\w-]+\.js$/.test(req.url)
        ? "default-src 'none'; connect-src https: http:"
        : "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    reply.header('X-Content-Type-Options', 'nosniff')
    const accountRequest =
      options.accounts && req.method === 'POST' && /^\/api\/workspace\/v1\/(login|logout|request)$/.test(req.url)
    const forwarded =
      'forwarded' in req.headers || 'x-forwarded-for' in req.headers || 'x-forwarded-host' in req.headers
    if (
      (!accountRequest && (req.hostname !== 'localhost' || forwarded)) ||
      (req.headers['sec-fetch-site'] === 'cross-site' && req.url.startsWith('/api/'))
    ) {
      return reply.code(403).send({ code: 'FORBIDDEN' })
    }
  })
  if (options.accounts) await accountApi(adapter.getInstance(), db, options.accounts, codes)
  if (webRoot) app.useStaticAssets({ root: webRoot, serveDotFiles: false })
  return { app }
}
