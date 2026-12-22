import { codexName } from '@aria/contracts/codex-profile'
import { validStepLimit } from '@aria/contracts/steps'
import type { CodexProfile, ModelChoice, ModelPrefs, ModelRef } from '@aria/contracts'

export type Scope = { host: string; workspace: string; user: string; assistant: string }
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>
const invalid: ModelChoice = { providerId: 'unavailable', model: '' }
export const refKey = (c: ModelRef) => JSON.stringify([c.providerId, c.model])
export const sameModel = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.model === b.model
export const retiredGateway = (choice?: ModelRef | null) => !!choice?.providerId.startsWith('gateway:')
export const retiredDefaultLabel = '原 Codex 网关已停用，请重新选择'
export function savedModelName(choice: ModelChoice) {
  const profile = codexProfile(choice)
  if (profile) return codexName(profile) + ' · ' + (choice.model || '跟随配置')
  return choice.model || '原模型'
}
export function codexProfile(choice?: ModelChoice | null): CodexProfile | undefined {
  return choice?.providerId === 'codex:local' ? 'local' : choice?.providerId === 'codex:aria' ? 'aria' : undefined
}
export function switchAllowed(current: ModelChoice, next: ModelChoice, pinned: boolean) {
  // Old gateway IDs are readable as source identities only. A matching
  // native model name can never authorize a change of recipient.
  if (retiredGateway(current) || retiredGateway(next)) return false
  if (!pinned) return true
  const profile = codexProfile(current)
  if (profile !== codexProfile(next)) return false
  if (!profile) return true
  return current.providerId === next.providerId && current.binding === next.binding
}
const validBinding = (binding: unknown) => {
  if (typeof binding !== 'string' || binding.length > 1024) return false
  if (/^local:[\w-]+$/.test(binding)) return true
  try {
    const pair = JSON.parse(binding)
    return Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === 'string' && v.length > 0)
  } catch {
    return false
  }
}
function parse(c: ModelChoice | null, scope: Scope): ModelChoice | null {
  if (c === null) return null
  if (
    typeof c?.providerId !== 'string' ||
    typeof c.model !== 'string' ||
    (c.binding !== undefined && typeof c.binding !== 'string') ||
    (c.effort !== undefined && typeof c.effort !== 'string')
  )
    return invalid
  if (retiredGateway(c)) {
    if (scope.workspace || scope.host !== 'mac' || !c.binding || !c.model) return invalid
    if (c.providerId !== 'gateway:local:' + c.binding && c.providerId !== 'gateway:aria:' + c.binding) return invalid
  } else if (codexProfile(c)) {
    if (scope.workspace || scope.host !== 'mac' || c.binding !== undefined) return invalid
  } else {
    if (!c.binding || !validBinding(c.binding)) return invalid
    const local = c.binding.startsWith('local:')
    if (scope.workspace && (local || c.providerId === 'legacy')) return invalid
    if (c.providerId === 'legacy') return c.model || c.effort ? invalid : c
    if (!c.model) return invalid
    if (local ? !/^local:[\w-]+$/.test(c.providerId) : c.providerId !== 'server:' + JSON.parse(c.binding)[0])
      return invalid
  }
  return c
}
function refs(items: unknown): ModelRef[] {
  return Array.isArray(items)
    ? items.flatMap((c) =>
        typeof c?.model === 'string' && typeof c.providerId === 'string'
          ? [{ providerId: c.providerId, model: c.model }]
          : [],
      )
    : []
}
function groups(value: unknown): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([, v]) => Array.isArray(v) && v.every((x) => typeof x === 'string')),
  )
}
export function modelStore(scope: Scope, storage?: Storage) {
  const db = () => storage ?? localStorage
  const suffix = JSON.stringify([scope.host, scope.user, scope.workspace, scope.assistant])
  const key = 'aria.model-choice.' + suffix
  const preferences = 'aria.model-prefs.' + suffix
  const oldSource = 'aria.chat.source.' + scope.assistant
  const oldBinding = 'aria.new-chat-model.' + scope.host + '.' + scope.assistant
  function save(c: ModelChoice | null) {
    if (retiredGateway(c)) throw Error(retiredDefaultLabel)
    const choice = c
      ? {
          providerId: c.providerId,
          model: c.model,
          ...(c.binding && { binding: c.binding }),
          ...(c.effort && { effort: c.effort }),
        }
      : null
    db().setItem(key, JSON.stringify({ version: 1, choice }))
    if (!scope.workspace) {
      try {
        db().removeItem(oldBinding)
        if (scope.host === 'mac') db().removeItem(oldSource)
      } catch {
        /* The versioned record now takes precedence. */
      }
    }
  }
  function read(): ModelChoice | null {
    try {
      const raw = db().getItem(key)
      if (raw !== null) {
        const value = JSON.parse(raw)
        return value?.version === 1 ? parse(value.choice, scope) : invalid
      }
      if (scope.workspace) return null
      const source = scope.host === 'mac' ? db().getItem(oldSource) : null
      const binding = db().getItem(oldBinding)
      if (source === null && binding === null) return null
      // Old keys have no model name. Only resolve these via an exact binding match.
      const c =
        source === 'local' || source === 'aria'
          ? { providerId: 'codex:' + source, model: '' }
          : source !== null && source !== 'direct'
            ? invalid
            : binding === null
              ? null
              : validBinding(binding)
                ? { providerId: 'legacy', model: '', binding }
                : invalid
      if (c !== invalid)
        try {
          save(c)
        } catch {
          /* Continue using the untouched legacy value. */
        }
      return c
    } catch {
      return invalid
    }
  }
  function prefs(): ModelPrefs {
    let p: Partial<ModelPrefs> = {}
    try {
      p = JSON.parse(db().getItem(preferences) ?? '{}') ?? {}
    } catch {}
    return { favorites: refs(p.favorites), recent: refs(p.recent), hidden: groups(p.hidden), order: groups(p.order) }
  }
  function update(next: ModelPrefs) {
    db().setItem(preferences, JSON.stringify(next))
  }
  function recent({ providerId, model }: ModelRef) {
    const choice = { providerId, model }
    if (retiredGateway(choice)) return
    const p = prefs()
    p.recent = [choice, ...p.recent.filter((x) => !sameModel(x, choice))].slice(0, 6)
    try {
      update(p)
    } catch {
      /* Optional display preferences never block sending. */
    }
  }
  const stepKey = 'aria.step-limit.' + suffix
  function stepLimit() {
    try {
      const value = Number(db().getItem(stepKey))
      return validStepLimit(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  function saveStepLimit(value: number | undefined) {
    if (value === undefined) db().removeItem(stepKey)
    else if (validStepLimit(value)) db().setItem(stepKey, String(value))
  }
  return { read, save, prefs, update, recent, stepLimit, saveStepLimit }
}
export function rankModels<
  T extends ModelRef & { providerName: string; label?: string; protocol?: { keywords: string } },
>(rows: T[], prefs: ModelPrefs, query: string, showHidden: boolean) {
  const search = query.trim().toLowerCase()
  const seen = new Set<string>()
  const group = new Map<string, number>()
  const indexes = new Map<string, number>()
  for (const [provider, names] of Object.entries(prefs.order))
    names.forEach((model, i) => indexes.set(refKey({ providerId: provider, model }), i))
  const favorites = new Map(prefs.favorites.map((row, index) => [refKey(row), index]))
  const history = new Map(prefs.recent.map((row, index) => [refKey(row), index]))
  const rank = (c: T): [number, number] => {
    const key = refKey(c)
    const favorite = favorites.get(key)
    if (favorite !== undefined) return [0, favorite]
    const recent = history.get(key)
    return recent !== undefined ? [1, recent] : [group.get(c.providerId)! + 2, indexes.get(key) ?? Infinity]
  }
  return rows
    .filter((c) => {
      if (!group.has(c.providerId)) group.set(c.providerId, group.size)
      const key = refKey(c)
      if (seen.has(key)) return false
      seen.add(key)
      if (search)
        return [c.model, c.providerName, c.label, c.protocol?.keywords].join(' ').toLowerCase().includes(search)
      return showHidden || !prefs.hidden[c.providerId]?.includes(c.model)
    })
    .sort((a, b) => {
      const [ga, ia] = rank(a)
      const [gb, ib] = rank(b)
      return ga - gb || ia - ib
    })
}
