import type {
  CodexModels,
  CodexProfile,
  CodexSettings,
  ModelChoice,
  ModelPanel,
  ProviderDescriptor,
  ReasoningSettings,
} from '@aria/contracts'
import { reasoningFor, type ModelReasoning } from '@aria/contracts/reasoning'
import { describeProtocol } from './provider-protocol'
import { codexName } from '@aria/contracts/codex-profile'
import { remote } from './api'
import { effortWarning, localProblem } from './local-model'
import { modelBindings, type LocalDraft } from './model-drafts'

type Profile = ModelPanel['profiles'][number]
export function serverBinding(entry: Pick<Profile, 'id' | 'modelRouteId'>) {
  return entry.modelRouteId ? JSON.stringify([entry.id, entry.modelRouteId]) : undefined
}
export type Option = ModelChoice & {
  providerName: string
  provider: ProviderDescriptor
  protocol: ReturnType<typeof describeProtocol>
  source: string
  label: string
  efforts: string[]
  reasoning?: ModelReasoning
  saved: string
  ultra?: string | undefined
  direct?: { id: string | null; profile: Profile | LocalDraft['profile']; draft?: LocalDraft }
}
const capabilities = { switchModelInSession: true, handoff: true }

export function directEffortWarning(row: Option, value?: string) {
  return row.direct && row.reasoning
    ? effortWarning(row.reasoning, value || row.saved || undefined, row.direct.profile.maxOutputTokens)
    : ''
}

export function directOptions(panel: ModelPanel, drafts: LocalDraft[]): Option[] {
  const rows: Option[] = []
  function add(
    providerId: string,
    providerName: string,
    direct: NonNullable<Option['direct']>,
    models: (ReasoningSettings & { model: string; binding?: string | undefined })[],
  ) {
    const { profile } = direct
    const entries = models.map((m) => ({
      ...m,
      controls: reasoningFor({
        format: profile.format,
        baseUrl: profile.baseUrl,
        model: m.model || profile.model,
        ...(m.reasoning && { reasoning: m.reasoning }),
      }),
    }))
    const provider: ProviderDescriptor = {
      id: providerId,
      name: providerName,
      engine: 'direct',
      capabilities: { ...capabilities, handoff: ['openai', 'openai-responses', 'anthropic'].includes(profile.format) },
      format: profile.format as ProviderDescriptor['format'],
      baseUrl: profile.baseUrl,
      models: entries.map(({ model, reasoningEffort, controls }) => ({
        id: model,
        efforts: controls.source === 'unknown' ? [] : controls.levels,
        ...(reasoningEffort && { defaultEffort: reasoningEffort }),
      })),
    }
    const protocol = describeProtocol(provider)
    for (const { model, binding, reasoningEffort, controls } of entries) {
      rows.push({
        providerId,
        providerName,
        provider,
        protocol,
        source: providerId,
        model,
        ...(binding && { binding }),
        label: direct.id === null ? '跟随助手默认' : model,
        efforts: controls.levels,
        reasoning: controls,
        saved: reasoningEffort ?? '',
        direct: direct.draft ? { ...direct, id: binding! } : direct,
      })
    }
  }
  const inherited = panel.profiles.find((p) => p.id === panel.effective.main)
  if (inherited) add('assistant', '助手默认', { id: null, profile: inherited }, [{ ...inherited, model: '' }])
  if (panel.localModels && !remote)
    for (const draft of drafts) {
      if (localProblem(draft.profile)) continue
      add(
        'local:' + draft.localId,
        '本机 · ' + draft.profile.name,
        { id: '', draft, profile: draft.profile },
        modelBindings(draft).map((m) => ({ ...m, binding: 'local:' + m.binding })),
      )
    }
  for (const p of panel.profiles)
    add(
      'server:' + p.id,
      (remote ? '远端 · ' : p.name.startsWith('服务端 · ') ? '' : '服务端 · ') + p.name,
      { id: p.id, profile: p },
      [{ ...p, binding: serverBinding(p) }],
    )
  return rows
}

export function codexChoice(profile: CodexProfile, settings?: CodexSettings): ModelChoice {
  const gateway = settings?.gateway
  return {
    providerId: gateway ? 'gateway:' + profile + ':' + gateway.id : 'codex:' + profile,
    model: settings?.model ?? '',
    ...(gateway && { binding: gateway.id }),
    ...(settings?.effort && { effort: settings.effort }),
  }
}
export function codexOptions(profile: CodexProfile, data: CodexModels): Option[] {
  const providerName = codexName(profile)
  const providerId = 'codex:' + profile
  const native: ProviderDescriptor = {
    id: providerId,
    name: providerName,
    engine: 'codex',
    profile,
    format: 'codex',
    models: data.models,
    capabilities,
  }
  const primary = data.models.find((m) => m.id === data.defaultModel)
  const follow = {
    id: '',
    label: '跟随配置' + (data.defaultModel ? ' · ' + data.defaultModel : ''),
    efforts: primary?.efforts ?? [],
    defaultEffort: primary?.defaultEffort ?? '',
    ultraEffort: primary?.ultraEffort,
  }
  const protocol = describeProtocol(native, data)
  return [follow, ...data.models].map((m) => ({
    providerId,
    providerName,
    provider: native,
    protocol,
    source: providerId,
    model: m.id,
    label: m.label,
    efforts: m.efforts,
    saved: data.defaultEffort || m.defaultEffort,
    ultra: m.ultraEffort,
  }))
}
export function codexSettings(option: Option, effort: string, current?: CodexSettings): CodexSettings {
  const { gateway: _, ...settings } = current ?? { disabled: [] }
  return { ...settings, model: option.model, effort }
}
