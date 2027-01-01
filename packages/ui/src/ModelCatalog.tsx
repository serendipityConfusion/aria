import { composing } from './dialog'
import { useEffect, useRef, useState } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { EffortSelect } from './EffortSelect'
import type { ModelDraft, ReasoningSettings } from '@aria/contracts'
import { effortIssue, reasoningFor } from '@aria/contracts/reasoning'
import { message } from './api'
import { checkDraft, type LocalDraft } from './model-drafts'
import { fetchModels } from './local-model'
import { modelName } from './local-response'
import './catalog.css'

type Props = {
  profile: ModelDraft
  saved: LocalDraft | undefined
  models: string[]
  disabled: boolean
  update: (names: string[]) => Promise<void> | void
  efforts: ReadonlyMap<string, ReasoningSettings>
  setEfforts: (next: Map<string, ReasoningSettings>) => void
  makeDefault: (name: string) => void
}

export function outdatedEfforts(profile: ModelDraft, models: string[], efforts: Props['efforts']) {
  return [profile.model.trim(), ...models].filter((model) => {
    const setting = efforts.get(model)
    if (!setting?.reasoningEffort) return false
    const controls = reasoningFor({ format: profile.format, baseUrl: profile.baseUrl, model, ...setting })
    return !!effortIssue(controls, setting.reasoningEffort, profile.maxOutputTokens)
  })
}

export function ModelCatalog(props: Props) {
  const { profile, models, saved, disabled, update } = props
  const [manual, setManual] = useState(false)
  const [input, setInput] = useState('')
  const [focused, setFocused] = useState('')
  const [loading, setLoading] = useState<'list' | 'add' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const request = useRef<AbortController | null>(null)
  const primary = profile.model.trim()
  const names = [...new Set([primary, ...models].filter(Boolean))]
  const selected = names.includes(focused) ? focused : primary
  const conflicts = new Set(outdatedEfforts(profile, models, props.efforts))
  const otherConflict = [...conflicts].find((name) => name !== selected)
  const busy = !!loading || disabled
  useEffect(() => {
    setLoading(null)
    setError('')
    setNotice('')
    return () => request.current?.abort()
  }, [profile.baseUrl, profile.format, profile.apiKey, profile.proxy, profile.anthropicVersion, primary])

  async function add(fromProvider: boolean) {
    if (busy) return
    setError('')
    setNotice('')
    const name = modelName(input)
    if (!fromProvider && !name) {
      setError('请输入有效的模型名，最多 160 个字符。')
      return
    }
    const controller = new AbortController()
    request.current = controller
    setLoading(fromProvider ? 'list' : 'add')
    try {
      if (fromProvider && saved) await checkDraft(saved)
      if (controller.signal.aborted) return
      const list = fromProvider ? await fetchModels(profile, controller.signal) : undefined
      const incoming = list?.map((m) => m.id) ?? [name]
      if (controller.signal.aborted) return
      const merged = [...new Set([...names, ...incoming])]
      const added = merged.length - names.length
      if (merged.length > 4097) throw Error('此提供方的模型过多，请先移除不需要的模型。')
      const target = fromProvider ? selected : name
      if (added) await update(merged.filter((n) => n !== primary))
      if (controller.signal.aborted) return
      if (list) {
        // Refresh existing IDs too. Keep explicit overrides and the saved choice.
        const next = new Map(props.efforts)
        for (const { id, provider } of list) {
          const previous = next.get(id)
          const override = previous?.reasoning?.override
          if (provider || previous?.reasoning?.provider) {
            const { reasoning: _, ...saved } = previous ?? {}
            next.set(id, {
              ...saved,
              ...((provider || override) && {
                reasoning: { ...(provider && { provider }), ...(override && { override }) },
              }),
            })
          }
        }
        props.setEfforts(next)
      }
      setFocused(target)
      if (fromProvider) setNotice('已获取 ' + incoming.length + ' 个模型，新增 ' + added + ' 个。')
      else {
        setManual(false)
        setInput('')
        setNotice(added ? '已添加模型。' : '模型已在列表中，已选中。')
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(message(e) + (fromProvider ? ' 可手动添加模型名。' : ''))
    } finally {
      if (!controller.signal.aborted) setLoading(null)
    }
  }
  return (
    <div className="model-catalog">
      <div className="catalog-heading">
        <strong title={profile.baseUrl}>可用模型列表 · {names.length}</strong>
        <button type="button" disabled={busy} onClick={() => void add(true)}>
          <RefreshCw />
          {loading === 'list' ? '正在获取…' : '获取模型'}
        </button>
        <button
          type="button"
          disabled={busy}
          aria-expanded={manual}
          onClick={() => {
            setError('')
            setNotice('')
            setManual(!manual)
          }}
        >
          <Plus />
          手动添加
        </button>
      </div>
      {models.length > 0 && (
        <select
          aria-label="管理可用模型"
          disabled={busy}
          value={selected}
          onChange={(e) => {
            setFocused(e.target.value)
            setNotice('')
          }}
        >
          {!primary && (
            <option value="" disabled>
              选择模型
            </option>
          )}
          {names.map((name) => (
            <option key={name} value={name}>
              {name}
              {name === primary ? '（默认）' : ''}
              {conflicts.has(name) ? '（请检查推理强度）' : ''}
            </option>
          ))}
        </select>
      )}
      {otherConflict && (
        <p role="alert">
          其他模型的原推理强度已不可用。
          <button type="button" disabled={busy} onClick={() => setFocused(otherConflict)}>
            检查 {otherConflict}
          </button>
        </p>
      )}
      {selected && (
        <EffortSelect
          key={JSON.stringify([selected, profile.format, profile.baseUrl])}
          profile={profile}
          model={selected}
          disabled={busy}
          settings={props.efforts.get(selected) ?? {}}
          change={(value) => props.setEfforts(new Map(props.efforts).set(selected, value))}
        />
      )}
      {selected && selected !== primary && (
        <div className="catalog-edit">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              props.makeDefault(selected)
              setNotice('')
            }}
          >
            设为默认模型
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void update(models.filter((m) => m !== selected))
              const next = new Map(props.efforts)
              next.delete(selected)
              props.setEfforts(next)
              setFocused('')
              setNotice('保存后，使用已移除模型的会话需重新选择。')
            }}
          >
            移除所选模型
          </button>
        </div>
      )}
      {manual && (
        <div className="catalog-input">
          <input
            aria-label="手动输入模型名"
            placeholder="输入服务商的模型 ID"
            autoComplete="off"
            autoFocus
            maxLength={160}
            value={input}
            disabled={busy}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !composing(e.nativeEvent)) {
                e.preventDefault()
                void add(false)
              }
            }}
          />
          <button type="button" disabled={busy || !input.trim()} onClick={() => void add(false)}>
            添加模型
          </button>
        </div>
      )}
      {error ? <p role="alert">{error}</p> : notice && <p role="status">{notice}</p>}
      <p>共用此提供方的地址和密钥。发布时只包含默认模型。</p>
    </div>
  )
}
