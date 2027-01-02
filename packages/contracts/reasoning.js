import { catalogReasoning, serviceAt } from './reasoning-catalog.js'
export { serviceAt }

// Codex presets also change agent behavior. Keep the preset as the selection value.
export function codexRequestEffort(effort, ultraEffort) {
  if (effort === 'ultra') return ultraEffort || ''
  if (effort === 'persistent') return 'disabled'
  return effort || ''
}

// These are the manual choices an adapter can encode, not a model capability claim.
const common = ['low', 'medium', 'high', 'xhigh', 'max']
export function effortsFor(format) {
  if (format === 'anthropic') return [...common]
  if (format === 'openai' || format === 'openai-responses') return ['none', 'minimal', ...common]
  return []
}

// The local relay only knows the protocol. Its client verifies the actual model.
export function relayEfforts(format) {
  const levels = effortsFor(format)
  return levels.length ? ['none', 'on', ...levels.filter((v) => v !== 'none')] : []
}

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const fields = (v, keys) => record(v) && Object.keys(v).every((k) => keys.includes(k))
const validLevels = (v, allowed) =>
  Array.isArray(v) &&
  v.length <= allowed.length &&
  v.every((e) => allowed.includes(e)) &&
  new Set(v).size === v.length &&
  (!v.includes('on') || (v.includes('none') && v.length === 2))

export function validReasoning(format, config) {
  if (config === undefined) return true
  if (!fields(config, ['provider', 'override'])) return false
  const { provider, override } = config
  const allowed = relayEfforts(format)
  if (override !== undefined && !validLevels(override, allowed)) return false
  if (provider === undefined) return override !== undefined
  return (
    fields(provider, ['levels', 'defaultEffort', 'thinking']) &&
    validLevels(provider.levels, allowed) &&
    (provider.defaultEffort === undefined || provider.levels.includes(provider.defaultEffort)) &&
    (provider.thinking === undefined || (format === 'anthropic' && ['adaptive', 'budget'].includes(provider.thinking)))
  )
}

// Keep a bounded projection of /models. Never persist provider strings, arbitrary
// settings, reasoning text or request fragments from an untrusted catalog.
export function advertisedReasoning(item, format, baseUrl) {
  const allowed = relayEfforts(format)
  if (!allowed.length || !record(item)) return
  const cap = item.capabilities
  const r = cap?.reasoning ?? item.reasoning
  if (r === false || r?.supported === false || item.supports_reasoning === false) return { levels: [] }
  const anthropic = format === 'anthropic' && cap?.effort
  if (record(anthropic) && typeof anthropic.supported === 'boolean') {
    const levels = anthropic.supported ? common.filter((e) => anthropic[e]?.supported === true) : []
    const types = cap.thinking?.supported === true && cap.thinking.types
    const thinking =
      types?.adaptive?.supported === true ? 'adaptive' : types?.enabled?.supported === true ? 'budget' : undefined
    if (types?.disabled?.supported === true) {
      if (!levels.length && thinking) levels.push('on')
      if (levels.length) levels.unshift('none')
    }
    if (levels.length || !anthropic.supported) return { levels, ...(thinking && { thinking }) }
  }
  const router = format !== 'anthropic' && serviceAt(baseUrl)?.name === 'OpenRouter'
  const values =
    router && r?.supported_efforts === null
      ? effortsFor(format)
      : (r?.supported_efforts ??
        r?.efforts ??
        r?.effort ??
        r?.levels ??
        item.supported_reasoning_efforts ??
        item.supportedReasoningEfforts ??
        item.supported_reasoning_levels ??
        item.reasoning_efforts)
  const toggle = r?.toggle === true || (router && r?.mandatory === false)
  const supplied = Array.isArray(values)
  if (!supplied && !toggle) {
    if (router && r?.mandatory === true) return { levels: [] }
    return
  }
  if (supplied && values.length > 64) return
  const raw = supplied ? values.map((v) => (typeof v === 'string' ? v : (v?.effort ?? v?.reasoningEffort))) : []
  const levels = allowed.filter((v) => v !== 'on' && raw.includes(v) && !(v === 'none' && r?.mandatory === true))
  if ((toggle || raw.includes('on')) && r?.mandatory !== true) {
    if (!levels.includes('none')) levels.unshift('none')
    if (levels.length === 1) levels.push('on')
  }
  if (!levels.length && raw.length && !raw.includes('default') && r?.mandatory !== true) return
  const value =
    r?.default_enabled === false
      ? 'none'
      : (r?.default_effort ??
        r?.default?.value ??
        item.default_reasoning_effort ??
        item.defaultReasoningEffort ??
        item.default_reasoning_level)
  return { levels, ...(levels.includes(value) && { defaultEffort: value }) }
}

// Older Anthropic thinking models require a minimum budget, strictly below max_tokens.
export const minThinkingTokens = 1024
export function thinkingBudget(effort, controls) {
  return effort === 'on' && controls?.thinking === 'budget' ? minThinkingTokens : 0
}

export function effortIssue(controls, effort, maxOutputTokens) {
  if (effort === undefined) return
  if (!controls.levels.includes(effort)) return 'unsupported'
  if (maxOutputTokens <= thinkingBudget(effort, controls)) return 'budget'
}

export function reasoningFor(target) {
  const { format, reasoning } = target
  const saved = validReasoning(format, reasoning) ? reasoning : undefined
  const known = saved?.provider ?? catalogReasoning(target)
  const levels = saved?.override ?? known?.levels ?? effortsFor(format)
  const source = saved?.override ? 'manual' : saved?.provider ? 'provider' : known ? 'catalog' : 'unknown'
  return {
    source,
    levels: [...levels],
    ...(levels.includes(known?.defaultEffort) && { defaultEffort: known.defaultEffort }),
    ...(known?.thinking && { thinking: known.thinking }),
  }
}

// No preference means no additional provider fields, including for older gateways.
export function effortFields(format, effort, baseUrl, options, maxTokens) {
  if (effort === undefined) return {}
  if (!(options?.levels ?? relayEfforts(format)).includes(effort)) throw Error('INVALID_MESSAGE')
  const service = serviceAt(baseUrl)?.name
  if (format === 'anthropic') {
    if (effort === 'none') return { thinking: { type: 'disabled' } }
    if (effort === 'on') {
      const budget = thinkingBudget(effort, options)
      if (budget && maxTokens <= budget) throw Error('INVALID_MODEL_CONFIG')
      return { thinking: budget ? { type: 'enabled', budget_tokens: budget } : { type: 'adaptive' } }
    }
    return { output_config: { effort } }
  }
  if (format === 'openai' && service === 'DeepSeek') {
    if (effort === 'none') return { thinking: { type: 'disabled' } }
    return { thinking: { type: 'enabled' }, ...(effort !== 'on' && { reasoning_effort: effort }) }
  }
  if (effort === 'on' || (effort === 'none' && (service === 'OpenRouter' || options?.levels.includes('on'))))
    return { reasoning: { enabled: effort === 'on' } }
  if (format === 'openai' && service !== 'OpenRouter') return { reasoning_effort: effort }
  // Request the public summary alongside an explicit effort on known OpenAI
  // Responses models. Custom gateways and an inherited default keep their wire format.
  if (
    format === 'openai-responses' &&
    service === 'OpenAI' &&
    effort !== 'none' &&
    options?.levels?.length &&
    options.source !== 'unknown'
  )
    return { reasoning: { effort, summary: 'auto' } }
  return { reasoning: { effort } }
}
