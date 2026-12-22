import type { CodexProfile, CodexResources, ModelFormat } from './index.js'

/** Display identity is not authority. Resolve the binding against current provider data before use. */
export type ModelChoice = {
  providerId: string
  model: string
  binding?: string
  effort?: string
}
export type ProviderDescriptor = {
  id: string
  name: string
  engine: 'direct' | 'codex'
  profile?: CodexProfile
  format: ModelFormat | 'demo'
  baseUrl?: string
  models: { id: string; label?: string; efforts: string[]; defaultEffort?: string }[]
  capabilities: { switchModelInSession: boolean | 'before-binding'; handoff: boolean }
}
export type ModelRef = Pick<ModelChoice, 'providerId' | 'model'>
export type ModelPrefs = {
  favorites: ModelRef[]
  hidden: Record<string, string[]>
  order: Record<string, string[]>
  recent: ModelRef[]
}
export type CodexModels = Pick<
  CodexResources,
  'models' | 'gateways' | 'defaultModel' | 'defaultEffort' | 'provider'
> & {
  wireApi?: 'openai' | 'openai-responses'
}
