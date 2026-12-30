import type { ToolInventory } from '@aria/contracts'
import { environmentFields, type PluginValues, type SettingField } from '@aria/contracts/system-plugins'

export function PluginFields<T extends PluginValues>({
  value,
  change,
  variables,
  edit,
  inventory,
  fields = environmentFields,
}: {
  value: T
  change: (next: T) => void
  variables: Record<string, string>
  edit: (key: string, text: string) => void
  inventory?: ToolInventory
  fields?: SettingField[]
}) {
  return (
    <>
      {fields.map((field) => {
        if (field.projectOnly && !inventory) return null
        const label = (inventory && field.projectLabel) || field.label
        const key = field.key
        const current = value[key]
        const selected = Array.isArray(current) ? current : []
        switch (field.type) {
          case 'text':
            return (
              <label key={key}>
                {label}
                <input
                  maxLength={field.maxLength}
                  value={String(current ?? '')}
                  onChange={(e) => change({ ...value, [key]: e.target.value })}
                />
              </label>
            )
          case 'number':
            return (
              <label key={key}>
                {label}
                <input
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={String(current ?? '')}
                  onChange={(e) => change({ ...value, [key]: Number(e.target.value) })}
                />
              </label>
            )
          case 'select':
            return (
              <label key={key}>
                {label}
                <select value={String(current ?? '')} onChange={(e) => change({ ...value, [key]: e.target.value })}>
                  {field.options.map(([v, title]) => (
                    <option key={v} value={v}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
            )
          case 'environment':
            return (
              <div key={key}>
                <label>
                  {label}
                  <textarea value={variables[key] ?? ''} onChange={(e) => edit(key, e.target.value)} />
                </label>
                <p>每行一个变量，例如 CI=true。支持 {field.allow.join('、')}。值会出现在审批中，请勿填写密钥。</p>
              </div>
            )
          case 'checkbox':
            return (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={!!value[field.key]}
                  onChange={(e) => change({ ...value, [key]: e.target.checked })}
                />
                {label}
              </label>
            )
          case 'inventory':
            return (
              <div key={key}>
                <p>{label}</p>
                {inventory?.managed.map((id) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(id)}
                      onChange={(e) =>
                        change({
                          ...value,
                          [key]: [
                            ...selected.filter((x) => x.split('/')[0] !== id.split('/')[0]),
                            ...(e.target.checked ? [id] : []),
                          ],
                        })
                      }
                    />
                    {id}
                  </label>
                ))}
              </div>
            )
        }
      })}
    </>
  )
}
