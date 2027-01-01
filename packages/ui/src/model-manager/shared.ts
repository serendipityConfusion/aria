import type { ModelDraft, ModelEntry, ModelChange } from '@aria/contracts'
import { assistant } from '../api'
import type { LocalDraft } from '../model-drafts'

export const assistantName = assistant === 'life' ? '生活助手' : '工作助手'
export const labels: Record<string, string> = {
  'model.saved': '发布模型',
  'model.deleted': '删除模型',
  'model.default': '更新服务端默认',
  'model.assistant': '更新助手配置',
}
export const defaults = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  'openai-responses': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6' },
}
export const formatLabel = (format: string) =>
  format === 'codex'
    ? 'Codex App Server'
    : format === 'openai-responses'
      ? 'OpenAI Responses'
      : format === 'openai'
        ? 'OpenAI 兼容'
        : format === 'demo'
          ? '离线'
          : 'Anthropic'
export const probeError = (code: string) =>
  (
    ({
      AUTH_FAILED: '密钥校验失败',
      PROXY_UNAVAILABLE: '代理不可达',
      TIMEOUT: '连接超时',
      MODEL_NETWORK: '模型网络连接失败',
      RATE_LIMITED: '请求受限',
      INVALID_RESPONSE: '响应格式不兼容',
    }) as Record<string, string>
  )[code] ?? '暂时不可用'

export function draftOf(p?: ModelEntry): ModelDraft {
  if (!p)
    return {
      name: '',
      format: 'openai',
      ...defaults.openai,
      contextWindow: 32768,
      maxOutputTokens: 4096,
      proxy: '',
      apiKey: '',
    }
  return {
    id: p.id,
    name: p.name,
    format: p.format === 'anthropic' || p.format === 'openai-responses' ? p.format : 'openai',
    baseUrl: p.baseUrl,
    model: p.model,
    ...(p.reasoning ? { reasoning: p.reasoning } : {}),
    ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
    apiKey: '',
    proxy: p.proxy,
    contextWindow: p.contextWindow,
    maxOutputTokens: p.maxOutputTokens,
    ...(p.temperature !== undefined && { temperature: p.temperature }),
    ...(p.timeoutSeconds && { timeoutSeconds: p.timeoutSeconds }),
    anthropicVersion: p.anthropicVersion ?? '2023-06-01',
  }
}
export const label = (p: ModelEntry) => p.name + ' · ' + p.model
export function usageText(entry: ModelEntry) {
  const usage = entry.usage
    ?.map(({ scope, main, compact }) => {
      const name = scope === 'default' ? '服务端默认' : scope === 'life' ? '生活助手' : '工作助手'
      return name + '（' + (main && compact ? '对话和压缩' : main ? '对话' : '压缩') + '）'
    })
    .join('、')
  return [usage, entry.conversationCount ? entry.conversationCount + ' 个会话' : ''].filter(Boolean).join('、')
}

export type PendingChange =
  Exclude<ModelChange, { kind: 'save' }> | { kind: 'publish'; item: LocalDraft } | { kind: 'discard'; item: LocalDraft }
