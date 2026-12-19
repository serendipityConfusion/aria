// No preference means no additional provider fields, including for older gateways.
const common = ['low', 'medium', 'high', 'xhigh']

// Codex presets also change agent behavior. Keep the preset as the selection value.
export function codexRequestEffort(effort, ultraEffort) {
  if (effort === 'ultra') return ultraEffort || ''
  if (effort === 'persistent') return 'disabled'
  return effort || ''
}

// Only Codex interprets these presets. Never add them to direct provider requests.
export function codexGatewayEfforts(native = []) {
  return [...effortsFor('openai-responses'), ...['ultra', 'persistent'].filter((e) => native.includes(e))]
}

export function effortsFor(format) {
  if (format === 'anthropic') return [...common, 'max']
  if (format === 'codex') return ['none', 'minimal', ...common]
  if (format === 'openai' || format === 'openai-responses') return ['none', 'minimal', ...common, 'max']
  return []
}

export function effortFields(format, effort) {
  if (effort === undefined) return {}
  if (!effortsFor(format).includes(effort)) throw Error('INVALID_MESSAGE')
  if (format === 'anthropic') return { output_config: { effort } }
  if (format === 'openai') return { reasoning_effort: effort }
  return { reasoning: { effort } }
}
