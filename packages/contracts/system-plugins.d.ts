type Base = { key: string; label: string; projectLabel?: string; projectOnly?: boolean }
export type SettingField = Base &
  (
    | { type: 'number'; min: number; max: number }
    | { type: 'select'; options: [string, string][] }
    | { type: 'environment'; allow: string[] }
    | { type: 'inventory' }
    | { type: 'checkbox' }
    | { type: 'text'; maxLength: number }
  )
export type PluginValues = Record<string, string | number | boolean | string[] | Record<string, string>>
export type PluginForm = {
  endpoint: string
  title: string
  open: string
  save: string
  success: string
  failure: string
  description: string
  notes: string[]
}
export const environmentKeys: readonly string[]
export const commandTimeout: { min: number; max: number }
export type SystemPlugin = {
  environment?: boolean
  settings?: PluginForm
  id: string
  name: string
  bundle?: boolean
  reuseOrder?: number
  bindings?: string[]
  tab?: string
  requires?: string[]
  fields?: SettingField[]
}
export const systemPlugins: readonly SystemPlugin[]
export const bundledPlugins: string[]
export const reusableBindings: string[]
export const desktopBindings: string[]
export const environmentFields: SettingField[]
export function parseEnvironment(text: string, allow?: readonly string[]): Record<string, string>
