import { useLayoutEffect, useRef } from 'react'
import { Boxes, Check, Clock3, Cloud, Laptop, Network, Server, Star, Terminal } from 'lucide-react'
import { codexRequestEffort } from '@aria/contracts/reasoning'
import type { ModelPrefs } from '@aria/contracts'
import { effortHint } from './CodexResources'
import type { Option } from './model-options'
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
  if (row.gateway) return Network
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
        const { provider, providerName, protocol, gateway } = row
        const Icon = providerIcon(row)
        const label = gateway ? gateway.name : providerName.replace(/^(本机|远端|服务端) · /, '')
        const location = gateway ? (provider.profile === 'aria' ? '独立' : '本机') : ''
        const note = gateway
          ? location + ' · ' + protocol.name
          : provider.engine === 'codex'
            ? protocol.detail
            : protocol.name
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
              {gateway && <small className="gateway-location">{location}</small>}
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
  if (!row)
    return (
      <section className="model-details empty">
        <p>单击查看协议和推理强度，双击直接切换可用模型。</p>
      </section>
    )
  const codex = row.provider.engine === 'codex'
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
      {adjustable && row.efforts.length > 0 ? (
        <fieldset
          className="effort-options"
          aria-label={codex ? 'Codex reasoning effort' : 'Chat reasoning effort'}
          aria-describedby={hintId}
          disabled={disabled}
        >
          <legend>{defaultOnly ? '新对话默认推理强度' : '推理强度'}</legend>
          <div className="effort-grid">
            {[...new Set(['', ...row.efforts])].map((level) => (
              <label key={level}>
                <input
                  type="radio"
                  name="model-effort"
                  value={level}
                  checked={value === level}
                  onChange={() => change(level)}
                />
                {level === 'xhigh' ? 'Extra High' : level || (row.saved ? 'Default · ' + row.saved : 'Default')}
                {value === level && <Check />}
              </label>
            ))}
          </div>
          <small id={hintId} aria-live="polite">
            {hint}
          </small>
        </fieldset>
      ) : (
        row.provider.format !== 'demo' && <p>{adjustable ? '该入口未提供推理档位。' : '沿用当前模型设置。'}</p>
      )}
    </section>
  )
}
