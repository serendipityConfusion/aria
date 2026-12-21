import type {
  CodexGateway,
  CodexModels,
  CodexProfile,
  CodexSettings,
  ModelChoice,
  ModelPanel,
  ProviderDescriptor,
} from '@aria/contracts'
import { codexGatewayEfforts, effortsFor } from '@aria/contracts/reasoning'
import { describeProtocol } from './provider-protocol'
import { remote } from './api'
import { localProblem } from './local-model'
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
  saved: string
  ultra?: string | undefined
  gateway?: CodexGateway
  direct?: { id: string | null; profile: Profile | LocalDraft['profile']; draft?: LocalDraft }
}
const capabilities = { switchModelInSession: true, handoff: false }

export function directOptions(panel: ModelPanel, drafts: LocalDraft[]): Option[] {
  const rows: Option[] = []
  function add(
    providerId: string,
    providerName: string,
    direct: NonNullable<Option['direct']>,
    models: { model: string; binding?: string | undefined; reasoningEffort?: string | undefined }[],
  ) {
    const { profile } = direct
    const efforts = effortsFor(profile.format)
    const provider: ProviderDescriptor = {
      id: providerId,
      name: providerName,
      engine: 'direct',
      capabilities: { ...capabilities, handoff: ['openai', 'openai-responses', 'anthropic'].includes(profile.format) },
      format: profile.format as ProviderDescriptor['format'],
      baseUrl: profile.baseUrl,
      models: models.map(({ model, reasoningEffort }) => ({
        id: model,
        efforts,
        ...(reasoningEffort && { defaultEffort: reasoningEffort }),
      })),
    }
    const protocol = describeProtocol(provider)
    for (const { model, binding, reasoningEffort } of models) {
      rows.push({
        providerId,
        providerName,
        provider,
        protocol,
        source: providerId,
        model,
        ...(binding && { binding }),
        label: direct.id === null ? '跟随助手默认' : model,
        efforts,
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
      [{ model: p.model, reasoningEffort: p.reasoningEffort, binding: serverBinding(p) }],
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
  const providerName = 'Codex · ' + (profile === 'aria' ? '独立' : '本机')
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
  const options: Option[] = [follow, ...data.models].map((m) => ({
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
  for (const gateway of data.gateways ?? []) {
    const id = 'gateway:' + profile + ':' + gateway.id
    const name = providerName + ' · ' + gateway.name
    const model = data.models.find((m) => m.id === gateway.model)
    const efforts = codexGatewayEfforts(model?.efforts)
    const provider: ProviderDescriptor = {
      ...native,
      id,
      name,
      format: gateway.format,
      baseUrl: gateway.baseUrl,
      models: [{ id: gateway.model, efforts }],
      capabilities: { ...capabilities, switchModelInSession: 'before-binding' },
    }
    options.push({
      providerId: id,
      providerName: name,
      provider,
      protocol: describeProtocol(provider),
      // A gateway binding identifies one model. Only group its display rows.
      source: JSON.stringify([profile, gateway.name, gateway.baseUrl, gateway.format]),
      model: gateway.model,
      binding: gateway.id,
      gateway,
      label: gateway.model,
      efforts,
      saved: gateway.effort || data.defaultEffort || model?.defaultEffort || '',
      ultra: model?.ultraEffort,
    })
  }
  return options
}
export function codexSettings(option: Option, effort: string, current?: CodexSettings): CodexSettings {
  const { gateway: _, ...settings } = current ?? { disabled: [] }
  return { ...settings, model: option.model, effort, ...(option.gateway && { gateway: option.gateway }) }
}
