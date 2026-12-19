import { useEffect, useRef, useState } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { EffortSelect } from './EffortSelect'
import type { ModelDraft, ReasoningEffort } from '@aria/contracts'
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
  update: (names: string[], selected?: string) => Promise<void> | void
} & (
  | { mode: 'picker'; selected: string; choose: (name: string) => void }
  | {
      mode: 'editor'
      efforts: ReadonlyMap<string, ReasoningEffort>
      setEffort: (model: string, v: ReasoningEffort | undefined) => void
      makeDefault: (name: string) => void
    }
)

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
  const selected = props.mode === 'picker' ? props.selected : names.includes(focused) ? focused : primary
  const busy = !!loading || disabled
  useEffect(() => {
    setLoading(null)
    setError('')
    setNotice('')
    return () => request.current?.abort()
  }, [profile.baseUrl, profile.format, profile.apiKey, profile.proxy, profile.anthropicVersion, primary])

  function choose(name: string) {
    if (props.mode === 'picker') props.choose(name)
    else setFocused(name)
  }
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
      const incoming = fromProvider ? await fetchModels(profile, controller.signal) : [name]
      if (controller.signal.aborted) return
      const merged = [...new Set([...names, ...incoming])]
      const added = merged.length - names.length
      if (merged.length > 4097) throw Error('此入口的可选模型过多，请先移除不需要的模型。')
      const target = fromProvider ? selected : name
      if (added)
        await update(
          merged.filter((n) => n !== primary),
          fromProvider ? undefined : target,
        )
      else if (!fromProvider) choose(name)
      if (controller.signal.aborted) return
      if (props.mode === 'editor') setFocused(target)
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
        <strong title={profile.baseUrl}>
          {props.mode === 'picker' ? profile.name : '可选模型'} · {names.length}
        </strong>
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
      {props.mode === 'editor' && models.length > 0 && (
        <select
          aria-label="管理可选模型"
          disabled={busy}
          value={selected}
          onChange={(e) => {
            choose(e.target.value)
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
              {name === primary ? '（入口默认）' : ''}
            </option>
          ))}
        </select>
      )}
      {props.mode === 'editor' && selected && (
        <>
          <label>
            Reasoning effort · {selected}
            <EffortSelect
              format={profile.format}
              disabled={busy}
              value={props.efforts.get(selected)}
              change={(v) => props.setEffort(selected, v)}
            />
          </label>
          <p>仅影响所选模型。较高强度可能增加耗时与费用。若服务商不支持此档位，请选「Default」。</p>
        </>
      )}
      {props.mode === 'editor' && selected && selected !== primary && (
        <div className="catalog-edit">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              props.makeDefault(selected)
              setNotice('')
            }}
          >
            设为入口默认
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void update(
                models.filter((m) => m !== selected),
                primary,
              )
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
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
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
      {props.mode === 'editor' && (
        <p>共用此入口的地址和密钥。{profile.format === 'codex' ? '仅在本机使用。' : '发布时只包含默认模型。'}</p>
      )}
    </div>
  )
}
