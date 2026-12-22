import type { CodexModels, ModelFormat, ProviderDescriptor } from '@aria/contracts'

type WireFormat = Exclude<ModelFormat, 'codex'>
export const protocols = {
  openai: { name: 'Chat Completions', path: '/chat/completions', vendor: 'OpenAI' },
  'openai-responses': { name: 'Responses', path: '/responses', vendor: 'OpenAI' },
  anthropic: { name: 'Messages', path: '/messages', vendor: 'Anthropic' },
} as const
const endpoints: WireFormat[] = ['openai', 'openai-responses', 'anthropic']

// Only suggest formats for known roots. Host names and model names alone do
// not establish what an arbitrary proxy supports.
const services: { name: string; root: string; formats: WireFormat[] }[] = [
  { name: 'OpenAI', root: 'https://api.openai.com/v1', formats: ['openai', 'openai-responses'] },
  { name: 'Anthropic', root: 'https://api.anthropic.com/v1', formats: ['anthropic'] },
  { name: 'DeepSeek', root: 'https://api.deepseek.com/v1', formats: ['openai'] },
  { name: 'DeepSeek', root: 'https://api.deepseek.com', formats: ['openai'] },
  { name: 'Gemini', root: 'https://generativelanguage.googleapis.com/v1beta/openai', formats: ['openai'] },
  { name: 'OpenRouter', root: 'https://openrouter.ai/api/v1', formats: ['openai', 'openai-responses'] },
]

export function identifyEndpoint(input: string) {
  const url = URL.parse(input)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(input)) return
  const path = url.pathname.replace(/\/+$/, '')
  const endpoint = endpoints.find((format) => path.endsWith(protocols[format].path))
  const root = url.origin + (endpoint ? path.slice(0, -protocols[endpoint].path.length).replace(/\/+$/, '') : path)
  const service = services.find((item) => item.root === root)
  return { root, endpoint, service }
}

export function wireFormat(format: ModelFormat) {
  return format === 'codex' ? 'openai-responses' : format
}

export function describeProtocol(provider: ProviderDescriptor, cli?: Pick<CodexModels, 'provider' | 'wireApi'>) {
  if (provider.format === 'demo') return { name: '离线演示', detail: '不发送模型请求', keywords: 'demo 离线演示' }
  const native = provider.engine === 'codex' && !provider.baseUrl
  const codex = provider.engine === 'codex' || provider.format === 'codex'
  const format = native ? cli?.wireApi : provider.engine === 'codex' ? 'openai-responses' : wireFormat(provider.format)
  const protocol = format && protocols[format]
  const service = provider.baseUrl && identifyEndpoint(provider.baseUrl)?.service?.name
  const name = protocol?.name ?? (native ? 'Codex App Server' : '未知协议')
  const detail = native
    ? ['Codex', cli?.provider].filter(Boolean).join(' · ')
    : [codex ? 'Codex' : service || (protocol && protocol.vendor + ' 兼容'), protocol?.path].filter(Boolean).join(' · ')
  return {
    name,
    detail,
    keywords: [name, detail, service, protocol?.vendor, protocol?.path, codex && 'Codex App Server']
      .filter(Boolean)
      .join(' '),
  }
}
