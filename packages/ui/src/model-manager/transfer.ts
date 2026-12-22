import type { ModelDraft } from '@aria/contracts'
import { modelName } from '../local-response.js'
import { identifyEndpoint, protocols } from '../provider-protocol.js'

const fields = ['name', 'model', 'format', 'baseUrl', 'contextWindow', 'maxOutputTokens'] as const
type Portable = Pick<ModelDraft, (typeof fields)[number]>

function valid(value: unknown): value is Portable {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(value, key))
  )
    return false
  const { name, model, format, baseUrl, contextWindow, maxOutputTokens } = value as Portable
  return (
    !!name &&
    modelName(name) === name &&
    name.length <= 64 &&
    !!model &&
    modelName(model) === model &&
    typeof format === 'string' &&
    Object.hasOwn(protocols, format) &&
    typeof baseUrl === 'string' &&
    baseUrl.length <= 2048 &&
    /^https?:\/\//i.test(baseUrl) &&
    !/[\s\\]/.test(baseUrl) &&
    !!identifyEndpoint(baseUrl) &&
    Number.isSafeInteger(contextWindow) &&
    contextWindow <= 2147483647 &&
    Number.isSafeInteger(maxOutputTokens) &&
    maxOutputTokens > 0 &&
    maxOutputTokens < contextWindow
  )
}

export function exportModel(profile: ModelDraft) {
  // Construct the payload explicitly. Never serialize the draft or its credential-bearing profile.
  const { name, model, format, baseUrl, contextWindow, maxOutputTokens } = profile
  const value = { name, model, format, baseUrl, contextWindow, maxOutputTokens }
  if (!valid(value)) throw Error('此配置无法导出，请检查接口格式、地址和预算。')
  for (const key of [profile.apiKey, profile.proxyAuth]) {
    if (key && [name, model, baseUrl].some((field) => field.includes(key) || field.includes(encodeURIComponent(key))))
      throw Error('导出字段含有凭据，请先移除。')
  }
  return JSON.stringify(value, null, 2)
}

export function importModel(text: string): ModelDraft {
  let value: unknown
  try {
    if (text.length <= 16384) value = JSON.parse(text)
  } catch {
    // Do not include invalid input or JSON parser excerpts in the error message.
  }
  if (!valid(value)) throw Error('配置无效。请粘贴 Aria 导出的无密钥配置，检查格式、地址和预算。')
  return { ...value, apiKey: '', proxy: '' }
}
