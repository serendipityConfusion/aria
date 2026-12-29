import { composing } from '../dialog'
import { useId, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'

export function DefaultModel({
  value,
  models,
  change,
  choose,
}: {
  value: string
  models: string[]
  change: (name: string) => void
  choose: (name: string, previous: string) => void
}) {
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  const [original, setOriginal] = useState<string>()
  const [index, setIndex] = useState(-1)
  const query = value === original ? '' : value.trim().toLowerCase()
  const matches =
    original === undefined
      ? []
      : [...new Set([original.trim(), ...models])].filter((name) => name && name.toLowerCase().includes(query))
  const open = original !== undefined && models.length > 0
  function start() {
    setOriginal(value)
    setIndex(-1)
    field.current?.select()
  }
  function select(name: string) {
    choose(name, original ?? value)
    setOriginal(undefined)
    setIndex(-1)
  }
  return (
    <div className="default-model-field">
      <label htmlFor={id}>默认模型</label>
      <div className="default-model-input">
        <input
          id={id}
          ref={field}
          required
          maxLength={160}
          value={value}
          role="combobox"
          autoComplete="off"
          placeholder="搜索或输入模型 ID"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? id + '-list' : undefined}
          aria-describedby={id + '-hint'}
          aria-activedescendant={open && matches[index] ? id + '-' + index : undefined}
          onFocus={start}
          onClick={() => {
            if (original === undefined) start()
          }}
          onChange={(e) => {
            if (original === undefined) setOriginal(value)
            change(e.target.value)
            setIndex(-1)
          }}
          onBlur={() => {
            if (original !== undefined && models.includes(value.trim())) select(value.trim())
            else setOriginal(undefined)
          }}
          onKeyDown={(e) => {
            if (composing(e.nativeEvent)) return
            if (e.key === 'Escape' && original !== undefined) {
              e.preventDefault()
              e.stopPropagation()
              change(original)
              setOriginal(undefined)
            } else if (e.key === 'Enter' && open) {
              e.preventDefault()
              const name = matches[index] ?? (matches.length === 1 ? matches[0] : undefined)
              if (name) select(name)
              else field.current?.blur()
            } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && models.length) {
              e.preventDefault()
              if (!open) {
                start()
                return
              }
              if (!matches.length) return
              const next =
                e.key === 'ArrowDown' ? (index + 1) % matches.length : index <= 0 ? matches.length - 1 : index - 1
              setIndex(next)
              document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' })
            }
          }}
        />
        {!!models.length && (
          <button
            type="button"
            aria-label="展开默认模型列表"
            aria-expanded={open}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (open) setOriginal(undefined)
              else {
                field.current?.focus()
                start()
              }
            }}
          >
            <ChevronDown />
          </button>
        )}
        {open && (
          <div id={id + '-list'} role="listbox" aria-label="默认模型候选" className="default-model-options">
            {matches.map((name, i) => (
              <div
                key={name}
                role="option"
                id={id + '-' + i}
                aria-selected={index === i || (index < 0 && name === value)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => select(name)}
              >
                {name}
              </div>
            ))}
            {!matches.length && <span>列表中没有匹配项，可直接使用输入的模型 ID。</span>}
          </div>
        )}
      </div>
      <p id={id + '-hint'}>
        此提供方默认使用的模型。
        {models.length ? '输入关键词筛选，或手动填写模型 ID。' : '可手动输入模型 ID，或点击下方「获取模型」。'}
      </p>
    </div>
  )
}
