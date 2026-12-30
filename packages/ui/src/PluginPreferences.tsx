import { PluginFields } from './PluginFields'
import {
  parseEnvironment,
  systemPlugins,
  type PluginForm,
  type PluginValues,
  type SettingField,
} from '@aria/contracts/system-plugins'
import { useState } from 'react'
import { api } from './api'
export function PluginPreferences({ available }: { available: Record<string, 'ready' | 'conflict' | undefined> }) {
  return (
    <>
      {systemPlugins.map(({ id, name, settings, fields }) => {
        if (!available[id] || !settings || !fields) return null
        return (
          <details key={id} className="local-install" aria-label={name}>
            <summary>
              {name} · {available[id] === 'ready' ? settings.title : '不可用'}
            </summary>
            {available[id] === 'conflict' ? (
              <p role="alert">请先停用同名插件 {id}。</p>
            ) : (
              <>
                <p>{settings.description}</p>
                <SettingsForm form={settings} fields={fields} />
                {settings.notes.map((note) => (
                  <p key={note}>{note}</p>
                ))}
              </>
            )}
          </details>
        )
      })}
    </>
  )
}
function SettingsForm({ form, fields }: { form: PluginForm; fields: SettingField[] }) {
  const [value, set] = useState<PluginValues>()
  const [variables, edit] = useState<Record<string, string>>({})
  const [busy, lock] = useState(false)
  const [status, note] = useState('')
  async function load(save: boolean) {
    if (busy) return
    lock(true)
    note('')
    try {
      const body = { ...value }
      if (save)
        for (const field of fields)
          if (field.type === 'environment') body[field.key] = parseEnvironment(variables[field.key] ?? '', field.allow)
      const next = await api<PluginValues>(form.endpoint, save ? body : undefined)
      const text: Record<string, string> = {}
      for (const field of fields)
        if (field.type === 'environment') {
          const values = next[field.key]
          if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('INVALID_INPUT')
          text[field.key] = Object.entries(values)
            .map((pair) => pair.join('='))
            .join('\n')
        }
      edit(text)
      set(next)
      note(save ? form.success : '')
    } catch {
      note(form.failure)
    } finally {
      lock(false)
    }
  }
  return (
    <div className="shell-settings">
      {!value ? (
        <button disabled={busy} onClick={() => void load(false)}>
          {form.open}
        </button>
      ) : (
        <>
          <PluginFields
            fields={fields}
            value={value}
            change={set}
            variables={variables}
            edit={(key, text) => edit({ ...variables, [key]: text })}
          />
          <button disabled={busy} onClick={() => void load(true)}>
            {form.save}
          </button>
        </>
      )}
      {(busy || status) && <p role="status">{busy ? '正在处理…' : status}</p>}
    </div>
  )
}
