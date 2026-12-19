import { useEffect, useState } from 'react'
import type { ConversationModel, ConversationModelChange, ModelPanel } from '@aria/contracts'
import { api, assistant, localCore, remote } from './api'
import { findLocal, isLocal, localChange, localProblem, localSelection } from './local-model'
import type { LocalDraft } from './model-drafts'

const key = 'aria.new-chat-model.' + (localCore ? 'mac.' : 'web.') + assistant
type Entry = Pick<ModelPanel['profiles'][number], 'id' | 'modelRouteId'>

// Local bindings rotate on connection changes. Server entry IDs can be reused,
// so remember the recipient as well. Never persist a draft or its credentials here.
export function serverBinding(entry: Entry) {
  return entry.modelRouteId ? JSON.stringify([entry.id, entry.modelRouteId]) : undefined
}

export function defaultLabel(panel: ModelPanel, drafts: LocalDraft[], binding: string | null) {
  if (binding === null) return panel.profiles.some((p) => p.id === panel.effective.main) ? '跟随助手默认' : '未设置'
  if (isLocal(binding) && panel.localModels) {
    for (const draft of drafts) {
      const option = localSelection(draft, binding)
      if (option && !localProblem(option.profile)) return option.profile.name + ' · ' + option.profile.model
    }
  }
  const entry = panel.profiles.find((p) => serverBinding(p) === binding)
  return entry ? entry.name + ' · ' + entry.model : '默认模型不可用'
}

function read() {
  if (remote) return null
  try {
    return localStorage.getItem(key)
  } catch {
    // Keep a blocked storage read distinct from an explicit reset.
    return 'unreadable'
  }
}

type Selection = { preview: ConversationModel; change?: ConversationModelChange }

async function resolve(binding: string, modelRouteId: string): Promise<Selection> {
  const [panel, draft] = await Promise.all([
    api<ModelPanel>('models'),
    isLocal(binding) ? findLocal(binding) : undefined,
  ])
  const entry = panel.profiles.find((p) => serverBinding(p) === binding)
  const common = { confirm: true as const, revision: panel.revision, modelRouteId }
  if (draft && panel.localModels && !localProblem(draft.profile)) {
    const { name, model, baseUrl } = draft.profile
    return {
      change: { ...common, ...localChange(draft) },
      preview: {
        id: binding,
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
  if (!entry) throw Error('默认模型不可用')
  return {
    change: { ...common, id: entry.id },
    preview: {
      id: entry.id,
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

export function useNewChatModel(blank: boolean, route: string | undefined, refresh: number) {
  const [binding, setBinding] = useState(read)
  const [loaded, setLoaded] = useState<{ binding: string; refresh: number; selection: Selection }>()
  useEffect(() => {
    setBinding(read())
  }, [blank])
  useEffect(() => {
    setLoaded(undefined)
    if (!blank || binding === null) return
    let disposed = false
    const modelRouteId = route ?? ''
    resolve(binding, modelRouteId)
      .catch((): Selection => ({
        preview: {
          id: 'unavailable',
          name: '默认模型不可用',
          model: '默认模型不可用',
          profile: 'unavailable',
          destination: '请重新选择或清除默认模型',
          destinations: [],
          deviceAllowed: false,
          modelRouteId,
        },
      }))
      .then((selection) => {
        if (!disposed) setLoaded({ binding, refresh, selection })
      })
    return () => {
      disposed = true
    }
  }, [blank, binding, route, refresh])
  const selection =
    blank &&
    loaded?.binding === binding &&
    loaded.refresh === refresh &&
    loaded.selection.preview.modelRouteId === (route ?? '')
      ? loaded.selection
      : undefined
  const loading = blank && binding !== null && !selection
  const check = () => {
    const latest = read()
    if (latest !== binding) {
      setBinding(latest)
      throw Error('新对话默认模型已在其他窗口更改，请核对后再试。')
    }
  }
  function save(next: string | null) {
    check()
    try {
      if (next === null) localStorage.removeItem(key)
      else localStorage.setItem(key, next)
    } catch {
      throw Error('无法保存默认模型，请检查本机存储权限。')
    }
    setBinding(next)
  }
  function forCreation() {
    check()
    if (binding === null) return {}
    if (!selection?.change) throw Error('默认模型不可用，请重新选择或清除默认模型。')
    return { model: selection.change }
  }
  return { binding, save, preview: selection?.preview, loading, forCreation }
}
