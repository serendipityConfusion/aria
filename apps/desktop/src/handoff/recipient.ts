import type { ConversationModelChange, ModelChoice, ModelDraft, ReasoningEffort } from '@aria/contracts'
import { effortsFor } from '@aria/contracts/reasoning'
import { owner, validBudget, type Runtime } from '@aria/assistant-core'
import { fingerprint } from '@aria/assistant-core/platform/hash'
import { budget } from './preview.js'

type Draft = {
  localId: string
  version: string
  binding?: string
  profile: ModelDraft
  models?: { model: string; binding: string; reasoningEffort?: string }[]
}
export type Recipient = {
  draftVersion?: string
  effort?: ReasoningEffort
  stamp: string
  recipient: string
  model: string
  limit: number
  change: ConversationModelChange
}

export function recipients(runtime: Runtime, drafts: () => Promise<Draft[]>) {
  // A null source follows the assistant. An absent source is a Codex transfer
  // or a recheck of an already pinned destination.
  return async (assistantId: string, choice: ModelChoice, sourceId?: string | null): Promise<Recipient> => {
    const panel = await runtime.modelSettings.list({ ...owner, assistantId })
    const { providerId, binding, model } = choice
    const common = {
      confirm: true as const,
      revision: panel.revision,
      modelRouteId: runtime.modelFor(assistantId).modelRouteId,
    }
    const invalid = (): never => {
      throw Error('HANDOFF_RECIPIENT')
    }
    function verified(
      profile: Pick<ModelDraft, 'name' | 'baseUrl' | 'model' | 'contextWindow' | 'maxOutputTokens' | 'proxy'> & {
        format: string
      },
      change: ConversationModelChange,
      version: string,
    ) {
      const url = URL.parse(profile.baseUrl)
      const { format, contextWindow, maxOutputTokens } = profile
      const effort = effortsFor(format).find((e) => e === choice.effort)
      if (
        !url ||
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        profile.proxy ||
        !['openai', 'anthropic', 'openai-responses'].includes(format) ||
        !profile.model.trim() ||
        /[\r\n]/.test(profile.model) ||
        !Number.isSafeInteger(contextWindow) ||
        !Number.isSafeInteger(maxOutputTokens) ||
        contextWindow > 2147483647 ||
        contextWindow <= maxOutputTokens ||
        maxOutputTokens <= 0 ||
        (choice.effort && !effort)
      )
        return invalid()
      return {
        ...(effort && { effort }),
        recipient: url.origin + (url.pathname === '/' ? '' : '/…') + (profile.name ? ' · ' + profile.name : ''),
        model: profile.model,
        limit: budget(contextWindow, maxOutputTokens),
        change,
        stamp: fingerprint([
          assistantId,
          choice,
          change,
          version,
          format,
          profile.model,
          profile.baseUrl,
          contextWindow,
          maxOutputTokens,
          'apiKey' in profile ? profile.apiKey : undefined,
          'reasoningEffort' in profile ? profile.reasoningEffort : undefined,
          'anthropicVersion' in profile ? profile.anthropicVersion : undefined,
        ]),
      }
    }
    if (providerId.startsWith('local:') && panel.localModels && binding?.startsWith('local:')) {
      const all = await drafts()
      const matches = all.flatMap((d) => {
        const models = [{ binding: d.binding ?? d.version, model: d.profile.model }, ...(d.models ?? [])]
        return models.filter((m) => 'local:' + m.binding === binding).map((m) => ({ d, m, models }))
      })
      const match = matches[0]
      if (matches.length !== 1 || !match || providerId !== 'local:' + match.d.localId || match.m.model !== model)
        return invalid()
      // All models in a single local provider share its endpoint and credentials.
      // Their per-model bindings differ, even for an ordinary in-place switch.
      if (match.models.some((m) => sourceId === 'local:' + m.binding)) return invalid()
      const { profile, version } = match.d
      const url = URL.parse(profile.baseUrl)
      if (
        url?.protocol === 'https:' &&
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
        !profile.apiKey?.trim()
      )
        return invalid()
      const { format, contextWindow, maxOutputTokens } = profile
      if (!validBudget(binding, { format, contextWindow, maxOutputTokens })) return invalid()
      return {
        ...verified(
          { ...profile, model },
          { ...common, id: binding, local: { format, contextWindow, maxOutputTokens } },
          version,
        ),
        draftVersion: version,
      }
    }
    const follow = providerId === 'assistant' && model === '' && !binding
    const p = panel.profiles.find((p) =>
      follow
        ? p.id === panel.effective.main
        : providerId === 'server:' + p.id && p.model === model && binding === JSON.stringify([p.id, p.modelRouteId]),
    )
    if (!p?.modelRouteId || p.id === (sourceId === null ? panel.effective.main : sourceId)) return invalid()
    // Pin the concrete profile even when the picker said “follow assistant”.
    return verified(p, { ...common, id: p.id }, p.modelRouteId)
  }
}
