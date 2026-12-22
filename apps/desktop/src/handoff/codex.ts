import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fingerprint } from '@aria/assistant-core/platform/hash'
import type { CodexProfile, CodexSettings, ModelChoice } from '@aria/contracts'
import { codexGatewayEfforts } from '@aria/contracts/reasoning'
import { codexPath } from '../codex/protocol.js'
import { CodexRpc, type NativeCodex } from '../codex/rpc.js'
import type { Gateways } from '../codex/gateway.js'
import { modelChoices } from '../codex/resources.js'
import { budget } from './preview.js'
import type { Saved } from '../codex/session.js'
import type { CodexTurnExtension } from '../codex/turn-extension.js'
import { currentChoice, type HandoffStore } from './store.js'

export type CodexRecipient = {
  profile: CodexProfile
  settings: CodexSettings
  provider: string
  recipient: string
  model: string
  stamp: string
  limit: number
}

// Probe the installed binary's own schema, without touching a user profile,
// starting a thread, invoking a model, or assuming a minimum version.
async function requireContext(native: NativeCodex) {
  const dir = await mkdtemp(join(tmpdir(), 'aria-schema-'))
  try {
    await promisify(execFile)(native.binary, ['app-server', 'generate-json-schema', '--experimental', '--out', dir], {
      cwd: dir,
      timeout: 6000,
      killSignal: 'SIGKILL',
      maxBuffer: 65536,
      env: { HOME: dir, CODEX_HOME: dir, PATH: codexPath },
    })
    const { properties, definitions } = JSON.parse(await readFile(join(dir, 'v2', 'TurnStartParams.json'), 'utf8'))
    const entry = definitions.AdditionalContextEntry.properties
    if (
      properties.additionalContext?.additionalProperties?.$ref !== '#/definitions/AdditionalContextEntry' ||
      ![properties.clientUserMessageId?.type].flat().includes('string') ||
      entry.kind?.$ref !== '#/definitions/AdditionalContextKind' ||
      entry.value?.type !== 'string' ||
      !entry.name ||
      !definitions.AdditionalContextKind?.enum?.includes('untrusted')
    )
      throw Error()
  } catch {
    throw Error('HANDOFF_CAPABILITY')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function codexProfile(choice: ModelChoice): CodexProfile | undefined {
  const [type, profile] = choice.providerId.split(':')
  if (type !== 'codex' && type !== 'gateway') return
  if (
    (profile !== 'local' && profile !== 'aria') ||
    (type === 'gateway'
      ? !choice.binding || choice.providerId !== 'gateway:' + profile + ':' + choice.binding
      : choice.binding !== undefined || choice.providerId !== 'codex:' + profile)
  )
    throw Error('HANDOFF_RECIPIENT')
  return profile
}

function address(value: string) {
  const url = URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error('HANDOFF_RECIPIENT')
  return url.origin + (url.pathname === '/' ? '' : '/…')
}

async function identify(
  client: CodexRpc,
  native: NativeCodex,
  cwd: string,
  profile: CodexProfile,
  choice: ModelChoice,
  gateways: Gateways,
): Promise<CodexRecipient> {
  const effort = choice.effort ?? ''
  const menu = await modelChoices(client, native, cwd)
  const selected = choice.model || menu.defaultModel
  const row = menu.models.find((m) => m.id === selected)
  const gateway = choice.binding ? await gateways.handoff(choice.binding) : undefined
  const levels = gateway ? codexGatewayEfforts(row?.efforts) : row?.efforts
  if (
    !selected ||
    (gateway ? choice.model !== gateway.view.model : !row && selected !== menu.defaultModel) ||
    (effort && !levels?.includes(effort))
  )
    throw Error('HANDOFF_RECIPIENT')
  const settings: CodexSettings = { model: selected, effort, disabled: [], ...(gateway && { gateway: gateway.view }) }
  const label = profile === 'aria' ? '独立 Codex' : '本机 Codex'
  if (gateway) {
    const { view, context, output } = gateway
    return {
      profile,
      settings,
      model: selected,
      provider: 'aria_' + view.id.slice(0, 24),
      limit: budget(context, output),
      recipient: address(view.baseUrl) + ' · ' + label + ' 网关',
      stamp: fingerprint([profile, settings, context, output]),
    }
  }
  const { config } = await client.call('config/read', { cwd, includeLayers: false })
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('HANDOFF_RECIPIENT')
  const provider = config.model_provider ?? 'openai'
  const service = config?.model_providers?.[provider]
  const base = service?.base_url ?? (provider === 'openai' ? config?.openai_base_url : undefined)
  const builtin = provider === 'openai' && !service && base == null
  if (
    !/^[\w.-]{1,128}$/.test(provider) ||
    (!builtin && typeof base !== 'string') ||
    (service?.wire_api && service.wire_api !== 'responses')
  )
    throw Error('HANDOFF_RECIPIENT')
  let account
  if (builtin || service?.requires_openai_auth) {
    const auth = await client.call('account/read', { refreshToken: false })
    if (!auth?.account && auth?.requiresOpenaiAuth !== false) throw Error('HANDOFF_RECIPIENT')
    account = auth.account
  }
  const recipient = (builtin ? 'OpenAI（Codex 内置）' : address(base)) + ' · ' + label
  // Keep provider details inside the host. Only the masked recipient leaves it.
  const window = config?.model_context_window
  const limit = Number.isSafeInteger(window) && window > 0 ? Math.min(1024, Math.floor(window / 4)) : budget()
  return {
    profile,
    settings,
    model: selected,
    provider,
    recipient,
    limit,
    stamp: fingerprint([
      profile,
      settings,
      provider,
      base,
      service,
      account,
      window,
      menu.defaultEffort,
      menu.defaultModel,
    ]),
  }
}

export async function resolveCodex(
  native: NativeCodex | null,
  cwd: string,
  profile: CodexProfile,
  choice: ModelChoice,
  gateways: Gateways,
) {
  if (!native) throw Error('CODEX_MISSING')
  await requireContext(native)
  const client: CodexRpc = new CodexRpc(
    native,
    cwd,
    ({ id }) => {
      if (id !== undefined) client.unsupported(id)
    },
    () => {},
    'plan',
  )
  const timer = setTimeout(() => void client.close(), 8000)
  try {
    await client.initialize()
    return await identify(client, native, cwd, profile, choice, gateways)
  } finally {
    clearTimeout(timer)
    await client.close()
  }
}

export class CodexDelivery {
  constructor(private getStore: () => HandoffStore) {}
  private get store() {
    return this.getStore()
  }
  private find(assistant: string, id: string) {
    return this.store.find(assistant, 'target_key', 'codex:' + id)
  }
  async pending(assistant: string, id: string) {
    const row = await this.find(assistant, id)
    if (
      !row ||
      row.status.delivery === 'unknown' ||
      row.status.delivery === 'bound' ||
      row.status.status !== 'departed'
    )
      throw Error('HANDOFF_LOCKED')
    return row.status.delivery === 'ready' ? row : undefined
  }
  async prepare(
    assistant: string,
    state: Saved,
    messageId: string,
    recipient: CodexRecipient,
    personal?: CodexTurnExtension,
  ): Promise<CodexTurnExtension> {
    const row = await this.find(assistant, state.id)
    if (
      !row ||
      !row.text ||
      row.status.delivery !== 'ready' ||
      row.status.handoffId !== state.handoffId ||
      state.handoffPin !== row.recipient ||
      row.recipient !== recipient.stamp ||
      state.profile !== recipient.profile ||
      fingerprint(state.settings) !== fingerprint(recipient.settings)
    )
      throw Error('STALE_REVISION')
    return {
      label: personal?.label,
      verify: async (client, native, gateways, provider, model) => {
        if (provider !== recipient.provider || model !== recipient.model) throw Error('HANDOFF_RECIPIENT')
        const current = await identify(client, native, state.path, recipient.profile, currentChoice(row), gateways)
        if (current.stamp !== row.recipient) throw Error('STALE_REVISION')
      },
      resolve: async () => {
        const selection = await personal?.resolve()
        const latest = await this.find(assistant, state.id)
        if (
          state.lastMessageId !== messageId ||
          state.status !== 'starting' ||
          !state.threadId ||
          !latest ||
          latest.status.delivery !== 'ready' ||
          latest.version !== row.version ||
          !latest.text ||
          latest.status.handoffId !== state.handoffId
        )
          throw Error('STALE_REVISION')
        const handoff = latest.text
        latest.dispatch = { messageId, threadId: state.threadId }
        latest.text = ''
        latest.status.delivery = 'bound'
        latest.status.updatedAt = Math.max(Date.now(), latest.status.updatedAt + 1)
        delete latest.status.awaitingMessage
        await this.store.save(latest)
        return {
          handoff,
          reference: selection?.reference,
          ...(selection?.refs && { refs: selection.refs }),
          hook: undefined,
        }
      },
    }
  }
  // Atomic with the saved transcript. A matching turn ID is evidence of
  // dispatch. After interruption we never automatically resend uncertain data.
  async observe(assistant: string, state: Saved, restart = false) {
    if (!state.handoffId) return
    const row = await this.find(assistant, state.id)
    if (!row?.dispatch || row.status.handoffId !== state.handoffId || row.status.delivery !== 'bound') return
    const { threadId, messageId } = row.dispatch
    const started =
      state.threadId === threadId && state.entries.some((e) => e.kind === 'user' && e.id === messageId && !!e.turnId)
    if (!started && !restart && !['failed', 'interrupted', 'completed'].includes(state.status)) return
    row.status.delivery = started ? 'sent' : 'unknown'
    row.status.updatedAt = Math.max(Date.now(), row.status.updatedAt + 1)
    await this.store.save(row)
  }
}
