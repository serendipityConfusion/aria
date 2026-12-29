import type { PluginDiagnostics, ToolDependency } from '@aria/contracts'
import type { InstalledPlugin } from './manifest.js'

// Manifests accept stable x.y.z only. A caret fixes the first nonzero component,
// a tilde fixes major and minor. Never silently pick another installed version.
export function matchesVersion(version: string, range: string) {
  const op = range[0]
  if (op !== '^' && op !== '~') return range === version
  const minimum = range.slice(1).split('.').map(Number)
  const actual = version.split('.').map(Number)
  const fixed = op === '~' ? 2 : minimum[0] ? 1 : minimum[1] ? 2 : 3
  const diff = actual.findIndex((n, i) => n !== minimum[i])
  return diff === -1 || (diff >= fixed && actual[diff]! > minimum[diff]!)
}

const owner = (dep: ToolDependency) => dep.tool.split('.')[0]!

/** Inspect a candidate as if selected, without enabling it or loading an executor. */
export class DependencyResolver {
  private readonly selected = new Map<string, InstalledPlugin>()
  private readonly installed = new Set<string>()
  constructor(packages: readonly { plugin: InstalledPlugin; active: boolean }[]) {
    for (const { plugin, active } of packages) {
      this.installed.add(plugin.id)
      if (active) this.selected.set(plugin.id, plugin)
    }
  }
  private provider(dep: ToolDependency) {
    const plugin = this.selected.get(owner(dep))
    if (plugin && matchesVersion(plugin.version, dep.range) && plugin.exports?.includes(dep.tool)) return plugin
  }
  private cycle(candidate: InstalledPlugin, first: InstalledPlugin) {
    const root = candidate.id
    const queue = [first]
    const parent = new Map<string, string>([[first.id, root]])
    for (const plugin of queue) {
      for (const skill of plugin.skills)
        for (const ref of skill.dependencies ?? []) {
          const next = owner(ref)
          if (next === root) {
            if (!candidate.exports?.includes(ref.tool) || !matchesVersion(candidate.version, ref.range)) continue
            const path = [plugin.id]
            while (path[0] !== first.id) path.unshift(parent.get(path[0]!)!)
            return [root, ...path, root]
          }
          if (parent.has(next)) continue
          const target = this.provider(ref)
          if (target) {
            parent.set(next, plugin.id)
            queue.push(target)
          }
        }
    }
  }
  inspect(candidate: InstalledPlugin): PluginDiagnostics {
    const references: PluginDiagnostics['references'] = []
    const cycles = new Map<string, string[] | undefined>()
    for (const skill of candidate.skills)
      for (const dep of skill.dependencies ?? []) {
        const id = owner(dep)
        const plugin = this.selected.get(id)
        const ref = { ...dep, skill: skill.id }
        if (!plugin) {
          references.push({ ...ref, status: this.installed.has(id) ? 'disabled' : 'missing' })
          continue
        }
        const cliVersion = plugin.cliVersions?.[dep.tool]
        const current = { ...ref, version: plugin.version, ...(cliVersion ? { cliVersion } : {}) }
        if (!matchesVersion(plugin.version, dep.range)) references.push({ ...current, status: 'version' })
        else if (!plugin.tools.some((tool) => tool.id === dep.tool)) references.push({ ...current, status: 'missing' })
        else if (!plugin.exports?.includes(dep.tool)) references.push({ ...current, status: 'private' })
        else if (id === 'trustedcli' && !plugin.cliPicker) references.push({ ...current, status: 'private' })
        else if (dep.cliRange && !cliVersion) references.push({ ...current, status: 'cliUnknown' })
        else if (dep.cliRange && cliVersion && !matchesVersion(cliVersion, dep.cliRange))
          references.push({ ...current, status: 'cliVersion' })
        else {
          if (!cycles.has(id)) cycles.set(id, this.cycle(candidate, plugin))
          const cycle = cycles.get(id)
          references.push({
            ...current,
            ...(cycle ? { status: 'cycle' as const, cycle } : { status: 'restricted' as const }),
          })
        }
      }
    return { exports: [...(candidate.exports ?? [])], references }
  }
}
