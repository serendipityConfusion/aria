import { useState } from 'react'
import type { ModelChange, ModelPanel, ModelRoute } from '@aria/contracts'
import { assistantName, label } from './shared'

export function Routing({
  kind,
  config,
  busy,
  ask,
}: {
  kind: 'default' | 'assistant'
  config: ModelPanel
  busy: boolean
  ask: (a: Extract<ModelChange, { kind: 'default' | 'assistant' }>) => void
}) {
  const server = kind === 'default'
  const initial = server ? config.defaults : config.assistant
  const [value, setValue] = useState<ModelRoute>(initial)
  const title = server ? '服务端默认' : assistantName
  const options = config.profiles.map((p) => (
    <option key={p.id} value={p.id}>
      {label(p)}
    </option>
  ))
  const model = (id: string) => config.profiles.find((p) => p.id === id)?.model ?? '未配置'
  return (
    <fieldset disabled={busy} className="routing">
      <legend>{title}</legend>
      <label>
        对话模型
        <select
          aria-label={server ? '服务端默认模型' : title + '对话模型'}
          value={value.main ?? ''}
          onChange={(e) =>
            setValue({
              ...value,
              main: e.target.value || null,
              compact: value.compact === 'follow' ? null : value.compact,
            })
          }
        >
          {value.main === 'unconfigured' && (
            <option disabled value="unconfigured">
              原模型已停用，请重选
            </option>
          )}
          <option value="">{server ? '启动配置 · ' + model(config.environment.main) : '跟随服务端默认'}</option>
          {options}
        </select>
      </label>
      <label>
        压缩模型
        <select
          aria-label={title + '压缩模型'}
          value={value.compact ?? ''}
          onChange={(e) => setValue({ ...value, compact: e.target.value || null })}
        >
          <option value="">
            {value.main
              ? '自动 · 跟随对话模型'
              : server
                ? '启动配置 · ' + model(config.environment.compact)
                : '跟随服务端默认'}
          </option>
          {value.compact === 'unconfigured' && (
            <option disabled value="unconfigured">
              原模型已停用，请重选
            </option>
          )}
          {!value.main && <option value="follow">跟随当前对话模型</option>}
          {options}
        </select>
      </label>
      <div className="model-actions">
        <button
          type="button"
          disabled={
            value.main === 'unconfigured' ||
            value.compact === 'unconfigured' ||
            (initial.main === value.main && initial.compact === value.compact)
          }
          onClick={() => ask({ kind, revision: config.revision, ...value, confirm: true })}
        >
          {server ? '保存服务端默认' : '保存助手配置'}
        </button>
        {(initial.main || initial.compact) && (
          <button
            type="button"
            onClick={() => ask({ kind, main: null, compact: null, confirm: true, revision: config.revision })}
          >
            {server ? '恢复启动配置' : '恢复默认'}
          </button>
        )}
      </div>
    </fieldset>
  )
}
