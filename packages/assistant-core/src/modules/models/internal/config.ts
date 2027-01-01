import type { ReasoningSettings } from '@aria/contracts'
import { defaultTimeoutSeconds, timedModelFetch, validTimeout } from '@aria/contracts/model-timeout'
import { fingerprint } from '../../../platform/hash.js'
import { endpoint, outbound } from '../../../platform/outbound.js'
import {
  noModel,
  demoProvider,
  openAIProvider,
  anthropicProvider,
  responsesProvider,
  type Provider,
} from './provider.js'

export const modelModes = ['openai', 'openai-responses', 'anthropic'] as const
export const profilePrefix = (mode: string) => 'ARIA_' + mode.replaceAll('-', '_').toUpperCase() + '_'

export function configuredProvider(
  env: NodeJS.ProcessEnv,
  mode = env.ARIA_DEFAULT_MODEL ?? env.ARIA_MODEL_MODE ?? 'unconfigured',
  reasoning?: ReasoningSettings['reasoning'],
): Provider {
  if (mode === 'unconfigured') return noModel
  if (mode === 'demo') return demoProvider
  if (!modelModes.some((value) => value === mode)) throw Error('INVALID_MODE')
  const prefix = profilePrefix(mode)
  const get = (key: string) => env[prefix + key]
  const key = get('API_KEY')
  if (!key?.trim() || /[\r\n]/.test(key)) throw Error('MISSING_' + prefix + 'API_KEY')
  const model = get('MODEL') ?? (mode === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-4.1-mini')
  const version = get('VERSION') ?? '2023-06-01'
  if (!model.trim() || model.length > 160 || !/^\d{4}-\d{2}-\d{2}$/.test(version)) throw Error('INVALID_MODEL')
  const temperature = get('TEMPERATURE') === undefined ? undefined : Number(get('TEMPERATURE'))
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 1))
    throw Error('INVALID_TEMPERATURE')
  const timeoutSeconds = Number(get('TIMEOUT_SECONDS') ?? env.ARIA_MODEL_TIMEOUT_SECONDS ?? defaultTimeoutSeconds)
  if (!validTimeout(timeoutSeconds)) throw Error('INVALID_MODEL_TIMEOUT')
  const contextWindow = Number(get('CONTEXT_WINDOW') ?? 32768)
  const maxOutputTokens = Number(get('MAX_OUTPUT_TOKENS') ?? 4096)
  if (
    !Number.isSafeInteger(contextWindow) ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens <= 0 ||
    contextWindow <= maxOutputTokens
  )
    throw Error('INVALID_MODEL_BUDGET')
  const allow = (env.ARIA_ALLOWED_PRIVATE_ORIGINS ?? '').split(',').map((s) => s.trim())
  const target = endpoint(
    get('BASE_URL') ?? 'https://api.' + (mode === 'anthropic' ? 'anthropic' : 'openai') + '.com/v1',
    allow,
  )
  const baseURL = target.url.href.replace(/\/+$/, '')
  const address = get('PROXY')
  const proxy = address ? endpoint(address, allow, true) : undefined
  const auth = get('PROXY_AUTH')
  if (auth && (!proxy || !auth.includes(':') || /[\r\n]/.test(auth))) throw Error('INVALID_PROXY_AUTH')
  const { transport: fetchModel, close } = outbound(target, proxy, auth)
  const transport = timedModelFetch(fetchModel, timeoutSeconds)
  const adapter =
    mode === 'openai'
      ? openAIProvider(key, model, transport, baseURL, temperature, reasoning)
      : mode === 'openai-responses'
        ? responsesProvider(key, model, transport, baseURL, temperature, reasoning)
        : anthropicProvider(key, model, transport, baseURL, version, temperature, reasoning)
  return {
    ...adapter,
    ...(temperature !== undefined && { temperature }),
    timeoutSeconds,
    proxied: !!proxy,
    contextWindow,
    maxOutputTokens,
    close,
    recipient: fingerprint({ mode, model, baseURL, version, proxy: proxy?.url.origin }),
  }
}
