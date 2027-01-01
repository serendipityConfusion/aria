import { useState } from 'react'
import type { ModelDraft, ReasoningEffort, ReasoningSettings } from '@aria/contracts'
import { reasoningFor, relayEfforts } from '@aria/contracts/reasoning'
import { effortWarning } from './local-model'

const labels: Record<ReasoningEffort, string> = {
  none: '关闭',
  on: '开启',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
}

export function effortLabel(level: string) {
  return Object.hasOwn(labels, level) ? labels[level as ReasoningEffort] : level
}

export function EffortSelect({
  profile,
  model,
  disabled,
  settings,
  change,
}: {
  profile: ModelDraft
  model: string
  disabled: boolean
  settings: ReasoningSettings
  change: (settings: ReasoningSettings) => void
}) {
  const [custom, setCustom] = useState(false)
  const [editing, setEditing] = useState(false)
  const { reasoning, reasoningEffort: value } = settings
  const controls = reasoningFor({
    format: profile.format,
    baseUrl: profile.baseUrl,
    model,
    ...(reasoning && { reasoning }),
  })
  const { levels, source, defaultEffort } = controls
  const warning = effortWarning(controls, value, profile.maxOutputTokens)
  const missing = value && !levels.includes(value)
  const unknown = source === 'unknown'
  const manual = source === 'manual'
  const choices = unknown && !custom && !value ? [] : levels
  const provider = reasoning?.provider
  const available = relayEfforts(profile.format).filter((level) => level !== 'on')
  function override(next?: ReasoningEffort[]) {
    const preferences = { ...(value && { reasoningEffort: value }) }
    change(
      provider || next
        ? {
            ...preferences,
            reasoning: { ...(provider && { provider }), ...(next && { override: next }) },
          }
        : preferences,
    )
  }
  return (
    <div className="catalog-reasoning">
      {(levels.length > 0 || value) && (
        <label>
          推理强度 · {model}
          <select
            aria-label="Model reasoning effort"
            disabled={disabled}
            value={value ?? ''}
            onChange={(e) => {
              if (e.target.value === 'custom') return setCustom(true)
              const effort = levels.find((level) => level === e.target.value)
              change({ ...(reasoning && { reasoning }), ...(effort && { reasoningEffort: effort }) })
            }}
          >
            <option value="">{defaultEffort ? '默认 · ' + effortLabel(defaultEffort) : '默认'}</option>
            {missing && (
              <option value={value} disabled>
                {value}（原设置，当前不可用）
              </option>
            )}
            {choices.map((level) => (
              <option key={level} value={level}>
                {effortLabel(level)} · {level}
              </option>
            ))}
            {!choices.length && unknown && <option value="custom">自定义…</option>}
          </select>
        </label>
      )}
      {warning && <p role="alert">{warning}</p>}
      <div className="catalog-reasoning-info">
        <span>
          {manual
            ? '已自定义'
            : unknown
              ? custom || value
                ? '请按服务商文档选择推理档位'
                : '未获取到档位，默认由服务商决定'
              : (source === 'provider' ? '服务商返回' : '内置目录') + (levels.length ? '' : ' · 不可调节')}
        </span>
        <button type="button" disabled={disabled} aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? '收起档位设置' : '自定义档位'}
        </button>
      </div>
      {editing && (
        <>
          <div role="group" aria-label="可选推理档位" className="catalog-levels">
            {available.map((level) => {
              const selected = levels.includes(level) && !unknown
              return (
                <button
                  key={level}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  onClick={() =>
                    override(available.filter((v) => (v === level ? !selected : !unknown && levels.includes(v))))
                  }
                >
                  {effortLabel(level)} · {level}
                </button>
              )
            })}
            <button
              type="button"
              disabled={disabled}
              aria-pressed={levels.includes('on')}
              onClick={() => override(['none', 'on'])}
            >
              仅开关
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-pressed={manual && !levels.length}
              onClick={() => override([])}
            >
              不可调节
            </button>
            {manual && (
              <button type="button" disabled={disabled} onClick={() => override()}>
                恢复自动识别
              </button>
            )}
          </div>
          <p>按服务商文档选择这个模型支持的档位，保存后同步到聊天选择器。手动设置优先于自动识别。</p>
        </>
      )}
    </div>
  )
}
