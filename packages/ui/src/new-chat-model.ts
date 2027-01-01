import { useCallback, useEffect, useState } from 'react'
import type {
  ConversationModel,
  ConversationModelChange,
  ModelPanel,
  ModelChoice,
  ReasoningSettings,
  CodexSettings,
} from '@aria/contracts'
import { api } from './api'
import { findLocal, isLocal, localChange, localProblem, localSelection } from './local-model'
import type { LocalDraft } from './model-drafts'

import { modelPreferences } from './chat/source'
import { savedModelName, codexProfile, retiredDefaultLabel, retiredGateway, sameModel } from './model-preferences'
import { serverBinding, codexOptions, codexSettings } from './model-options'
import { effortIssue, reasoningFor, type ReasoningTarget } from '@aria/contracts/reasoning'
export { serverBinding }

export function defaultLabel(panel: ModelPanel, drafts: LocalDraft[], choice: ModelChoice | null) {
  if (retiredGateway(choice)) return retiredDefaultLabel
  const profile = codexProfile(choice)
  if (profile && choice) return savedModelName(choice)
  const binding = choice ? (choice.binding ?? 'unavailable') : null
  if (binding === null) return panel.profiles.some((p) => p.id === panel.effective.main) ? '跟随助手默认' : '未设置'
  if (isLocal(binding) && panel.localModels) {
    for (const draft of drafts) {
      const option = localSelection(draft, binding)
      if (option && !localProblem(option.profile)) return option.profile.name + ' · ' + option.profile.model
    }
  }
  const entry = panel.profiles.find((p) => serverBinding(p) === binding)
  return entry ? entry.name + ' · ' + entry.model : '默认模型不可用 · ' + (choice?.model || '原模型')
}

type Selection = { preview?: ConversationModel; change?: ConversationModelChange; settings?: CodexSettings }

async function resolve(choice: ModelChoice, modelRouteId: string): Promise<Selection> {
  if (retiredGateway(choice)) throw Error(retiredDefaultLabel)
  const profile = codexProfile(choice)
  if (profile) {
    if (!choice.model && !choice.effort) return {}
    const rows = codexOptions(profile, await api('agent/models', { profile }))
    const row = rows.find((r) => sameModel(r, choice) && r.binding === choice.binding)
    if (!row || (choice.effort && !row.efforts.includes(choice.effort))) throw Error('默认模型不可用')
    return { settings: codexSettings(row, choice.effort ?? '') }
  }
  if (choice.providerId === 'assistant') return {}
  const { binding } = choice
  if (!binding) throw Error('默认模型不可用')
  function matches(providerId: string, profile: ReasoningTarget & ReasoningSettings & { maxOutputTokens: number }) {
    return (
      (choice.providerId === 'legacy' || sameModel(choice, { providerId, model: profile.model })) &&
      !effortIssue(reasoningFor(profile), choice.effort || profile.reasoningEffort, profile.maxOutputTokens)
    )
  }
  const [panel, draft] = await Promise.all([
    api<ModelPanel>('models'),
    isLocal(binding) ? findLocal(binding) : undefined,
  ])
  const entry = panel.profiles.find((p) => serverBinding(p) === binding)
  const common = { confirm: true as const, revision: panel.revision, modelRouteId }
  if (draft && panel.localModels && !localProblem(draft.profile) && matches('local:' + draft.localId, draft.profile)) {
    const { name, model, baseUrl } = draft.profile
    return {
      change: { ...common, ...localChange(draft) },
      preview: {
        id: binding,
        inputBudget: draft.profile.contextWindow - draft.profile.maxOutputTokens,
        name,
        model,
        profile: draft.profile.format,
        ...(draft.profile.reasoningEffort ? { reasoningEffort: draft.profile.reasoningEffort } : {}),
        destination: baseUrl,
        destinations: [new URL(baseUrl).host + '（本机直连）'],
        deviceAllowed: false,
        modelRouteId,
      },
    }
  }
  if (!entry || !matches('server:' + entry.id, entry)) throw Error('默认模型不可用')
  return {
    change: { ...common, id: entry.id },
    preview: {
      id: entry.id,
      inputBudget: entry.contextWindow - entry.maxOutputTokens,
      name: entry.name,
      model: entry.model,
      profile: entry.format,
      ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      destination: entry.baseUrl,
      destinations: entry.baseUrl === 'local' ? [] : [entry.baseUrl],
      deviceAllowed: entry.modelRouteId === modelRouteId,
      modelRouteId,
    },
  }
}

export function useNewChatModel(
  blank: boolean,
  route: string | undefined,
  refresh: number,
  available: boolean | undefined,
) {
  const [saved, setSaved] = useState(() => modelPreferences().read())
  // A choice for this draft stays independent from defaults saved for subsequent conversations.
  const [override, choose] = useState<ModelChoice | null>()
  const choice = override === undefined ? saved : override
  const binding = choice?.binding ?? null
  const [loaded, setLoaded] = useState<{ key: string; selection: Selection }>()
  const modelRouteId = route ?? ''
  const profile = codexProfile(choice)
  // A direct reasoning adjustment has no effect on the recipient. Keep its
  // verified preview usable until the refreshed selection is available.
  const key = JSON.stringify([
    choice?.providerId,
    choice?.model,
    binding,
    modelRouteId,
    profile ? choice?.effort : refresh,
    profile && available,
  ])
  const reset = useCallback(() => {
    choose(undefined)
    setSaved(modelPreferences().read())
  }, [])
  useEffect(() => {
    if (!blank || !choice || (profile && available === undefined)) {
      setLoaded(undefined)
      return
    }
    let disposed = false
    const local = override && isLocal(binding)
    const result = profile && !available ? Promise.reject() : resolve(choice, modelRouteId)
    result
      .catch((): Selection => ({
        preview: {
          id: local ? binding : 'unavailable',
          name: '默认模型不可用',
          model: retiredGateway(choice)
            ? '原 Codex 网关已停用'
            : local
              ? '本机模型不可用'
              : '默认模型不可用 · ' + savedModelName(choice),
          profile: 'unavailable',
          destination: '请重新选择或清除默认模型',
          destinations: [],
          deviceAllowed: false,
          modelRouteId,
        },
      }))
      .then((selection) => {
        if (!disposed) setLoaded({ key, selection })
      })
    return () => {
      disposed = true
    }
  }, [blank, key, choice, profile, modelRouteId, override, binding])
  const selection = blank && loaded?.key === key ? loaded.selection : undefined
  const loading = blank && !!choice && choice.providerId !== 'assistant' && !selection
  function check() {
    const latest = modelPreferences().read()
    if (JSON.stringify(latest) !== JSON.stringify(saved)) {
      setSaved(latest)
      throw Error('新对话默认模型已在其他窗口更改，请核对后再试。')
    }
  }
  function save(next: ModelChoice | null) {
    check()
    try {
      modelPreferences().save(next)
    } catch {
      throw Error('无法保存默认模型，请检查本机存储权限。')
    }
    // Clearing a broken default must allow recovery without losing the unsent text.
    if (blank && override === undefined && selection?.preview?.profile !== 'unavailable') choose(choice)
    setSaved(next)
  }
  function forCreation() {
    if (override === undefined) check()
    if (!choice || choice.providerId === 'assistant') return {}
    if (!selection?.change) throw Error('默认模型不可用，请重新选择或清除默认模型。')
    return { model: selection.change }
  }
  return {
    binding,
    choice,
    saved,
    save,
    choose,
    reset,
    settings: selection?.settings,
    preview: selection?.preview,
    loading,
    forCreation,
    check: () => {
      if (override === undefined) check()
    },
  }
}
