import { environmentKeys, commandTimeout } from '@aria/contracts/system-plugins'
import type { ShellSettings } from '@aria/contracts'
export function settings(input: unknown): ShellSettings {
  const v = input as ShellSettings
  if (
    !v ||
    !Number.isInteger(v.timeout) ||
    v.timeout < commandTimeout.min ||
    v.timeout > commandTimeout.max ||
    !['brew', 'system'].includes(v.path) ||
    !v.env ||
    typeof v.env !== 'object' ||
    Array.isArray(v.env)
  )
    throw Error('INVALID_INPUT')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(v.env)) {
    if (!environmentKeys.includes(key) || typeof value !== 'string' || !/^[A-Za-z0-9_+./:-]{1,64}$/.test(value))
      throw Error('INVALID_INPUT')
    env[key] = value
  }
  if (
    v.managed !== undefined &&
    (!Array.isArray(v.managed) ||
      v.managed.length > 7 ||
      v.managed.some(
        (id) =>
          typeof id !== 'string' ||
          !/^(?:nvm|pyenv|java|maven|gradle|rustup|corepack)\/[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]{0,119}$/.test(id),
      ) ||
      new Set(v.managed.map((s) => s.split('/')[0])).size !== v.managed.length)
  )
    throw Error('INVALID_INPUT')
  return {
    timeout: v.timeout,
    path: v.path,
    env,
    ...(v.managed?.length && { managed: v.managed }),
    ...(v.build === true && { build: true }),
    ...(v.gradle === true && { gradle: true }),
  }
}
