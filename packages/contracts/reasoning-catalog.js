// Offline snapshot of model controls, cross-checked against OpenCode's models.dev
// catalogs (2e80555b, 2027-01-01) and provider docs. Match IDs within a service
// and API only. An absent ID is unknown, an empty list has no adjustable control.
const services = [
  { name: 'OpenAI', root: 'https://api.openai.com/v1', formats: ['openai', 'openai-responses'] },
  { name: 'Anthropic', root: 'https://api.anthropic.com/v1', formats: ['anthropic'] },
  { name: 'DeepSeek', root: 'https://api.deepseek.com/v1', formats: ['openai', 'openai-responses'] },
  { name: 'DeepSeek', root: 'https://api.deepseek.com', formats: ['openai', 'openai-responses'] },
  { name: 'Gemini', root: 'https://generativelanguage.googleapis.com/v1beta/openai', formats: ['openai'] },
  { name: 'OpenRouter', root: 'https://openrouter.ai/api/v1', formats: ['openai', 'openai-responses'] },
]

export function serviceAt(baseUrl) {
  if (!baseUrl) return
  const url = URL.parse(baseUrl)
  if (!url || url.username || url.password || url.search || url.hash) return
  const root = url.href.replace(/\/+$/, '')
  return services.find((s) => s.root === root)
}

const standard = ['low', 'medium', 'high']
const extra = [...standard, 'xhigh']
const full = [...extra, 'max']
const flash = ['none', 'low', 'high', 'max']
const toggle = ['none', 'on']
const catalog = new Map()

function add(service, ids, levels, options = {}) {
  for (const id of ids.split(' ')) catalog.set(service + '/' + id, { levels, ...options })
}

add('OpenAI', 'gpt-4.1 gpt-4.1-mini gpt-4.1-nano gpt-4o gpt-4o-mini gpt-4-turbo gpt-4 gpt-3.5-turbo chat-latest', [])
add(
  'OpenAI',
  'gpt-4.1-2025-04-14 gpt-4.1-mini-2025-04-14 gpt-4.1-nano-2025-04-14 gpt-4o-2024-05-13 gpt-4o-2024-08-06 gpt-4o-2024-11-20 gpt-4o-mini-2024-07-18',
  [],
)
add('OpenAI', 'o1 o3 o3-mini o4-mini gpt-5-codex gpt-5.1-codex gpt-5.1-codex-mini', standard)
add('OpenAI', 'gpt-5 gpt-5-mini gpt-5-nano', ['minimal', ...standard])
add('OpenAI', 'gpt-5-2025-08-07 gpt-5-mini-2025-08-07 gpt-5-nano-2025-08-07', ['minimal', ...standard])
add('OpenAI', 'gpt-5.1', ['none', ...standard])
add('OpenAI', 'gpt-5.1-codex-max gpt-5.2-codex', extra)
add('OpenAI', 'gpt-5.2 gpt-5.3-codex gpt-5.4 gpt-5.4-mini gpt-5.4-nano gpt-5.5', ['none', ...extra])
add('OpenAI', 'gpt-5.2-2025-12-11 gpt-5.4-2026-03-05 gpt-5.4-mini-2026-03-17 gpt-5.4-nano-2026-03-17', [
  'none',
  ...extra,
])
add('OpenAI', 'gpt-5.2-pro gpt-5.4-pro gpt-5.5-pro', ['medium', 'high', 'xhigh'])
add('OpenAI', 'gpt-5.6 gpt-5.6-luna gpt-5.6-sol gpt-5.6-terra gpt-6-luna gpt-6-sol gpt-6.1-terra', ['none', ...full])
add('OpenAI', 'gpt-6-astra gpt-6.1-sol gpt-6.2-astra gpt-6.2-sol gpt-6.3-astra', full)

add('Anthropic', 'claude-3-haiku-20240307 claude-3-5-haiku-latest claude-3-5-sonnet-latest', [])
add('Anthropic', 'claude-haiku-4-5 claude-haiku-4-5-20251001 claude-sonnet-4-5 claude-sonnet-4-5-20250929', toggle, {
  thinking: 'budget',
})
add('Anthropic', 'claude-opus-4-5 claude-opus-4-5-20251101', ['none', ...standard])
add('Anthropic', 'claude-opus-4-6 claude-sonnet-4-6', ['none', ...standard, 'max'])
add('Anthropic', 'claude-opus-4-7 claude-opus-4-8 claude-opus-5 claude-sonnet-5', ['none', ...full])
add('Anthropic', 'claude-haiku-5-5', ['none', ...full], { defaultEffort: 'medium' })
add('Anthropic', 'claude-fable-5', full)
add('Anthropic', 'claude-fable-5-1 claude-fable-5-2 claude-sonnet-5-5', full, { defaultEffort: 'high' })
add('Anthropic', 'claude-opus-5-5 claude-opus-5-6 claude-sonnet-5-6', full, { defaultEffort: 'medium' })

add('DeepSeek', 'deepseek-flash deepseek-v4-flash deepseek-v4-flash-vision-exp deepseek-v4-pro', flash, {
  defaultEffort: 'high',
})
add('DeepSeek', 'deepseek-chat deepseek-reasoner', [])

// Gemini's OpenAI compatibility endpoint exposes effort, not the native generateContent schema.
add('Gemini', 'gemini-2.0-flash gemini-2.0-flash-lite', [])
add('Gemini', 'gemini-2.5-flash gemini-2.5-flash-lite', ['none', ...standard])
add(
  'Gemini',
  'gemini-2.5-pro gemini-3.1-pro-preview gemini-3.1-pro-preview-customtools gemini-3.7-flash gemini-3.8-flash gemini-4-argon gemini-4-carbon',
  standard,
)
add('Gemini', 'gemini-3-pro-preview', ['low', 'high'])
add('Gemini', 'gemini-3-flash-preview gemini-3.1-flash-lite gemini-3.5-flash gemini-3.5-flash-lite gemini-3.6-flash', [
  'minimal',
  ...standard,
])
add('Gemini', 'gemini-4-hydrogen gemini-4-neon', extra)

add(
  'OpenRouter',
  'openai/gpt-4.1 openai/gpt-4.1-mini openai/gpt-4.1-nano openai/gpt-4o openai/gpt-4o-mini deepseek/deepseek-chat deepseek/deepseek-r1-0528',
  [],
)
add('OpenRouter', 'openai/gpt-5 openai/gpt-5-mini openai/gpt-5-nano google/gemini-3.5-flash google/gemini-3.6-flash', [
  'minimal',
  ...standard,
])
add('OpenRouter', 'openai/gpt-5.1', ['none', ...standard])
add(
  'OpenRouter',
  'openai/gpt-5.2 openai/gpt-5.3-codex openai/gpt-5.4 openai/gpt-5.4-mini openai/gpt-5.4-nano openai/gpt-5.5',
  ['none', ...extra],
)
add('OpenRouter', 'openai/gpt-5.2-pro openai/gpt-5.4-pro openai/gpt-5.5-pro', ['medium', 'high', 'xhigh'])
add(
  'OpenRouter',
  'openai/gpt-5.6-luna openai/gpt-5.6-sol openai/gpt-5.6-terra openai/gpt-6-luna openai/gpt-6-sol openai/gpt-6.1-terra anthropic/claude-haiku-5.5',
  ['none', ...full],
)
add(
  'OpenRouter',
  'anthropic/claude-opus-4.7 anthropic/claude-opus-4.8 anthropic/claude-opus-5 anthropic/claude-sonnet-5',
  ['none', ...full],
)
add('OpenRouter', 'openai/gpt-6-astra openai/gpt-6.1-sol openai/gpt-6.2-sol openai/gpt-6.3-astra', full)
add(
  'OpenRouter',
  'openai/gpt-6.2-astra anthropic/claude-fable-5 anthropic/claude-fable-5.1 anthropic/claude-fable-5.2 anthropic/claude-opus-5.5 anthropic/claude-opus-5.6 anthropic/claude-sonnet-5.5 anthropic/claude-sonnet-5.6',
  full,
)
add('OpenRouter', 'deepseek/deepseek-v4-flash deepseek/deepseek-v4-pro', ['none', 'high', 'xhigh'])
add('OpenRouter', 'deepseek/deepseek-v4.1-flash deepseek/deepseek-v4.1-flash-1214 moonshotai/kimi-k3', flash)
add(
  'OpenRouter',
  'deepseek/deepseek-v3.2 google/gemini-2.5-flash-lite anthropic/claude-haiku-4.5 anthropic/claude-sonnet-4.5 anthropic/claude-opus-4.5 moonshotai/kimi-k2.5 moonshotai/kimi-k2.6 z-ai/glm-5',
  toggle,
)
add('OpenRouter', 'anthropic/claude-opus-4.6 anthropic/claude-sonnet-4.6', ['none', ...standard, 'max'])
add('OpenRouter', 'google/gemini-3-flash-preview google/gemini-3.1-flash-lite', ['none', 'minimal', ...standard])
add('OpenRouter', 'google/gemini-3.1-pro-preview openai/gpt-oss-120b openai/gpt-oss-20b', standard)

export function catalogReasoning({ format, baseUrl, model }) {
  const service = serviceAt(baseUrl)
  if (!service?.formats.includes(format)) return
  return catalog.get(service.name + '/' + model)
}
