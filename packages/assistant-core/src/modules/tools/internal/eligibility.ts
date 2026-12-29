import { fingerprint } from '../../../platform/hash.js'
import type { Scope } from '../../../platform/scope.js'
import type { AccessDecision, AccessPolicy } from '../../access/contract/index.js'
import type { LoadedSkill, ToolDecl } from '../../plugins/contract/index.js'

type Source = Pick<LoadedSkill, 'id' | 'version' | 'binding'>
type Candidate = {
  tool: ToolDecl
  version: string
  access: AccessDecision
  sources: Source[]
}
type Step = {
  scope: Scope
  profileId: string
  recipient: string
  skill: LoadedSkill
}

// Only check is available here. No executors, approvals, search dispatch or audit.
// Use one invocation per step. Different resource scopes never share an offer.
export async function scanTools(policy: AccessPolicy, steps: readonly Step[]) {
  const identities = new Map<string, string>()
  const candidates = new Map<string, Candidate>()
  for (const { skill, scope, profileId, recipient } of steps) {
    const { id, version, binding } = skill
    const source: Source = { id, version, ...(binding ? { binding } : {}) }
    for (const tool of skill.tools) {
      const toolVersion = skill.toolVersions?.[tool.id] ?? version
      const signature = fingerprint([toolVersion, skill.toolDigests?.[tool.id] ?? null, tool])
      const prior = identities.get(tool.id)
      if (prior && prior !== signature) throw Error('TOOL_ID_CONFLICT')
      identities.set(tool.id, signature)
      const access = await policy.check({
        scope,
        profileId,
        operation: tool.effect === 'write' ? 'tool_write' : 'tool_read',
        toolId: tool.id,
        permission: tool.permission,
        target: tool.target,
        ...(tool.implementation?.kind === 'cli' && tool.implementation.program === 'trusted'
          ? { cliMode: tool.implementation.command.mode }
          : {}),
        ...(tool.implementation ? { localTool: tool.implementation.kind } : {}),
      })
      const key = fingerprint([scope, profileId, recipient, signature, !!binding, access])
      const existing = candidates.get(key)
      if (!existing) candidates.set(key, { tool, version: toolVersion, access, sources: [source] })
      else if (!existing.sources.some((s) => s.id === id && s.version === version && s.binding === binding))
        existing.sources.push(source)
    }
  }
  return [...candidates.values()]
}
