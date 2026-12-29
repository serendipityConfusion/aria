import type { RegisteredSkill, RegisteredTool, SkillRegistry, ToolRegistry, ToolDecl } from '../contract/index.js'
import type { InstalledPlugin } from './manifest.js'

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

export function registerPlugins(
  plugins: readonly InstalledPlugin[],
  supported: (tool: ToolDecl, version: string) => boolean,
): { tools: ToolRegistry; skills: SkillRegistry } {
  const declarations = new Map<string, RegisteredTool>()
  const entries = new Map<string, RegisteredSkill>()
  const owners = new Set<string>()
  for (const { id: pluginId, version, digest, tools, skills } of structuredClone(plugins)) {
    if (owners.has(pluginId)) throw Error('DUPLICATE_PLUGIN')
    owners.add(pluginId)
    for (const tool of tools) {
      if (!tool.id.startsWith(pluginId + '.') || declarations.has(tool.id)) throw Error('INVALID_TOOL_ID')
      if (!supported(tool, version)) throw Error('UNSUPPORTED_TOOL')
      declarations.set(tool.id, freeze({ pluginId, version, digest, tool }))
    }
    for (const skill of skills) {
      if (entries.has(skill.id)) throw Error('DUPLICATE_SKILL')
      if (
        !skill.id.startsWith(pluginId + '.') ||
        skill.toolIds.some((id) => declarations.get(id)?.pluginId !== pluginId)
      )
        throw Error('INVALID_SKILL_REFERENCE')
      entries.set(skill.id, freeze({ ...skill, pluginId, version }))
    }
  }
  const tools = Object.freeze([...declarations.values()])
  const skills = Object.freeze([...entries.values()])
  return {
    tools: Object.freeze({ get: (id: string) => declarations.get(id), all: () => tools }),
    skills: Object.freeze({ all: () => skills }),
  }
}
