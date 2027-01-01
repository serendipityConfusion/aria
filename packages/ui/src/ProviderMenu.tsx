import { useLayoutEffect, useRef, useState } from 'react'
import { Boxes, Check, Clock3, Cloud, Laptop, Server, Star, Terminal } from 'lucide-react'
import { codexRequestEffort } from '@aria/contracts/reasoning'
import type { ModelPrefs } from '@aria/contracts'
import { effortHint } from './CodexResources'
import { effortLabel } from './EffortSelect'
import { directEffortWarning, type Option } from './model-options'
import { rankModels, refKey } from './model-preferences'

const filters = [
  { id: 'all', label: '全部模型', Icon: Boxes },
  { id: 'favorites', label: '我的收藏', Icon: Star },
  { id: 'recent', label: '最近使用', Icon: Clock3 },
]
export function visibleModels(options: Option[], prefs: ModelPrefs, source: string, query: string, hidden: boolean) {
  if (source === 'all') return rankModels(options, prefs, query, hidden)
  const collection = source === 'favorites' || source === 'recent' ? prefs[source] : undefined
  const keys = collection && new Set(collection.map(refKey))
  const rows = options.filter((row) => (keys ? keys.has(refKey(row)) : row.source === source))
  return rankModels(rows, { ...prefs, favorites: collection ?? [], recent: [] }, query, hidden)
}

export function providerIcon(row: Option) {
  if (row.provider.engine === 'codex') return Terminal
  if (row.direct?.draft) return Laptop
  return row.providerName.startsWith('远端') ? Cloud : Server
}

export function ProviderMenu({
  options,
  source,
  change,
  busy,
}: {
  options: Option[]
  source: string
  change: (source: string) => void
  busy: boolean
}) {
  const menu = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const reveal = () =>
      menu.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [source])
  const sources = new Map<string, Option>()
  for (const row of options) {
    if (row.providerId !== 'assistant' && !sources.has(row.source)) sources.set(row.source, row)
  }
  return (
    <nav ref={menu} className="provider-menu" aria-label="筛选提供方">
      {filters.map(({ id, label, Icon }) => (
        <button key={id} disabled={busy} aria-pressed={source === id} onClick={() => change(id)}>
          <Icon />
          {label}
        </button>
      ))}
      {sources.size > 0 && <div className="provider-divider">提供方</div>}
      {Array.from(sources.values(), (row) => {
        const { provider, providerName, protocol } = row
        const Icon = providerIcon(row)
        const label = providerName.replace(/^(本机|远端|服务端) · /, '')
        const note = provider.engine === 'codex' ? protocol.detail : protocol.name
        return (
          <button
            key={row.source}
            disabled={busy}
            aria-pressed={source === row.source}
            aria-label={providerName + ' · ' + protocol.name}
            title={[providerName, protocol.name, protocol.detail, provider.baseUrl].filter(Boolean).join(' · ')}
            onClick={() => change(row.source)}
          >
            <Icon />
            <span>
              {label}
              <small>{note}</small>
            </span>
          </button>
        )
      })}
    </nav>
  )
}

export function ModelDetails({
  row,
  value,
  change,
  disabled,
  scope,
}: {
  row: Option | undefined
  value: string
  change: (next: string) => void
  disabled: boolean
  scope: 'chat' | 'handoff' | 'default' | 'locked'
}) {
  const [custom, setCustom] = useState(false)
  if (!row)
    return (
      <section className="model-details empty">
        <p>
          {scope === 'default'
            ? '单击查看协议和推理强度，双击设为新对话默认。'
            : '单击查看协议和推理强度。同一提供方内可双击切换。'}
        </p>
      </section>
    )
  const codex = row.provider.engine === 'codex'
  const unknown = row.reasoning?.source === 'unknown'
  const collapsed = unknown && !custom && !value
  const warning = directEffortWarning(row, value)
  const inherited = row.saved || row.reasoning?.defaultEffort
  const defaultLabel = codex
    ? row.saved
      ? 'Default · ' + row.saved
      : 'Default'
    : inherited
      ? '默认 · ' + effortLabel(inherited)
      : '默认'
  const adjustable = scope !== 'locked'
  const defaultOnly = scope === 'default'
  const hint = defaultOnly
    ? '保存后仅用于新对话，当前会话不变。'
    : codex
      ? effortHint(value || row.saved, codexRequestEffort(value || row.saved, row.ultra)) ||
        '模型和推理强度仅用于当前对话。'
      : scope === 'handoff'
        ? '所选强度会保留到首条消息发送，之后刷新会恢复模型设置。'
        : '仅本次对话生效，刷新后恢复模型设置。'
  const hintId = codex ? 'codex-effort-hint' : 'direct-effort-hint'
  return (
    <section className="model-details" aria-label="模型详情">
      <div className="protocol-info">
        <strong>{row.protocol.name}</strong>
        <small title={row.protocol.detail}>{row.protocol.detail}</small>
      </div>
      {warning && <p role="alert">{warning}</p>}
      {adjustable && (row.efforts.length > 0 || (!codex && value)) ? (
        <fieldset
          className="effort-options"
          aria-label={codex ? 'Codex reasoning effort' : 'Chat reasoning effort'}
          aria-describedby={hintId}
          disabled={disabled}
        >
          <legend>{defaultOnly ? '新对话默认推理强度' : '推理强度'}</legend>
          <div className="effort-grid">
            {[...new Set(['', ...(collapsed ? [] : row.efforts)])].map((level) => (
              <label key={level}>
                <input
                  type="radio"
                  name="model-effort"
                  value={level}
                  checked={value === level}
                  onChange={() => change(level)}
                />
                {!level ? defaultLabel : !codex ? effortLabel(level) : level === 'xhigh' ? 'Extra High' : level}
                {value === level && <Check />}
              </label>
            ))}
            {collapsed && (
              <button type="button" onClick={() => setCustom(true)}>
                自定义…
              </button>
            )}
          </div>
          <small id={hintId} aria-live="polite">
            {unknown && '服务商未提供档位，请按接口说明选择。'}
            {hint}
          </small>
        </fieldset>
      ) : (
        row.provider.format !== 'demo' &&
        (!adjustable || codex) && <p>{adjustable ? '该入口未提供推理档位。' : '沿用当前模型设置。'}</p>
      )}
    </section>
  )
}
