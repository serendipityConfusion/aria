import { useRef } from 'react'
import { ArrowUpToLine, Check, CircleCheck, Eye, EyeOff, Star } from 'lucide-react'
import type { ModelPrefs } from '@aria/contracts'
import type { Option } from './model-options'
import { refKey, sameModel } from './model-preferences'
import { providerIcon } from './ProviderMenu'

export function ModelRows({
  rows,
  source,
  pending,
  defaultRow,
  busy,
  prefs,
  edit,
  choose,
  activate,
  saveDefault,
}: {
  rows: Option[]
  source: string
  pending: Option | undefined
  defaultRow: Option | undefined
  busy: boolean
  prefs: ModelPrefs
  edit: (prefs: ModelPrefs) => void
  choose: (row: Option) => void
  activate: (row: Option) => void
  saveDefault: (row: Option) => void
}) {
  // Native double-clicks can land on a different row if the list moves.
  const firstClick = useRef<Option | undefined>(undefined)
  const favorites = new Set(prefs.favorites.map(refKey))
  const recent = new Set(prefs.recent.map(refKey))
  function groupFor(row: Option) {
    if (source !== 'all') return source
    const key = refKey(row)
    if (favorites.has(key)) return 'favorites'
    if (recent.has(key)) return 'recent'
    return row.source
  }
  return (
    <>
      {rows.map((row, index) => {
        const { model, providerId } = row
        const favorite = favorites.has(refKey(row))
        const hiddenNames = prefs.hidden[providerId] ?? []
        const isHidden = hiddenNames.includes(model)
        const activeRow = pending && sameModel(pending, row)
        const group = groupFor(row)
        const mixed = group === 'favorites' || group === 'recent'
        const Icon = providerIcon(row)
        const setDefault = row === defaultRow
        const star = favorite ? '取消收藏' : '收藏'
        const hide = isHidden ? '取消隐藏' : '隐藏'
        const canOrder = row.provider.models.length > 1 && !!model
        return (
          <div key={refKey(row)}>
            {source === 'all' && (index === 0 || groupFor(rows[index - 1]!) !== group) && (
              <div className="picker-group">
                {group === 'favorites'
                  ? '收藏'
                  : group === 'recent'
                    ? '最近使用'
                    : row.providerName + ' · ' + row.protocol.name}
              </div>
            )}
            <div className="picker-row" data-provider={providerId} data-hidden={isHidden}>
              <button
                data-model={model}
                aria-label={[row.label, row.providerName, row.protocol.name].join(' · ')}
                disabled={busy}
                aria-pressed={!!activeRow}
                title={[row.label, row.providerName, row.protocol.name, row.provider.baseUrl]
                  .filter(Boolean)
                  .join(' · ')}
                onClick={(event) => {
                  if (event.detail === 1) firstClick.current = row
                  choose(row)
                }}
                onDoubleClick={() => {
                  if (firstClick.current === row) activate(row)
                  firstClick.current = undefined
                }}
              >
                <Icon className="model-icon" />
                <span className="model-name">
                  {row.label}
                  {row.direct?.id === null ? (
                    <small>{row.direct.profile.model}</small>
                  ) : (
                    mixed && (
                      <small>
                        {row.providerName} · {row.protocol.name}
                      </small>
                    )
                  )}
                </span>
                {activeRow && <Check />}
              </button>
              {index < 9 && (
                <kbd aria-hidden="true">
                  {/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl '}
                  {index + 1}
                </kbd>
              )}
              {providerId !== 'assistant' && (
                <>
                  {canOrder && (
                    <button
                      aria-label="组内置顶"
                      title="组内置顶"
                      disabled={busy}
                      onClick={() =>
                        edit({
                          ...prefs,
                          order: {
                            ...prefs.order,
                            [providerId]: [model, ...(prefs.order[providerId] ?? []).filter((n) => n !== model)],
                          },
                        })
                      }
                    >
                      <ArrowUpToLine />
                    </button>
                  )}
                  <button
                    className={favorite ? 'favorite' : ''}
                    title={star}
                    aria-label={star}
                    disabled={busy}
                    onClick={() =>
                      edit({
                        ...prefs,
                        favorites: favorite
                          ? prefs.favorites.filter((f) => !sameModel(f, row))
                          : [...prefs.favorites, { providerId, model }],
                      })
                    }
                  >
                    <Star fill={favorite ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    title={hide}
                    aria-label={hide}
                    disabled={busy}
                    onClick={() =>
                      edit({
                        ...prefs,
                        hidden: {
                          ...prefs.hidden,
                          [providerId]: isHidden ? hiddenNames.filter((n) => n !== model) : [...hiddenNames, model],
                        },
                      })
                    }
                  >
                    {isHidden ? <Eye /> : <EyeOff />}
                  </button>
                  <button
                    className="set-default"
                    aria-current={setDefault}
                    disabled={busy}
                    title={[setDefault ? '已设为新对话默认' : '设为新对话默认', row.provider.baseUrl]
                      .filter(Boolean)
                      .join(' · ')}
                    aria-label={'设为新对话默认 ' + row.label}
                    onClick={() => saveDefault(row)}
                  >
                    <CircleCheck fill={setDefault ? 'var(--tint)' : 'none'} />
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}
