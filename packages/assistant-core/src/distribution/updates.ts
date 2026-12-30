import type { RegistryRelease } from '@aria/contracts'
import { matchesVersion } from '../modules/plugins/internal/dependencies.js'

export function compareVersions(a: string, b: string) {
  const right = b.split('.').map(Number)
  for (const [i, n] of a.split('.').map(Number).entries()) {
    const diff = n - right[i]!
    if (diff) return diff
  }
  return 0
}
// Never cross a caret boundary (including pre-1.0 releases) without explicit activation.
export function compatibleUpdate(current: RegistryRelease, releases: RegistryRelease[]) {
  if (current.kind !== 'plugin' || current.withdrawn) return
  return releases
    .filter(
      (r) =>
        r.kind === 'plugin' &&
        r.id === current.id &&
        !r.withdrawn &&
        matchesVersion(r.version, '^' + current.version) &&
        compareVersions(r.version, current.version) > 0,
    )
    .sort((a, b) => compareVersions(b.version, a.version))[0]
}
