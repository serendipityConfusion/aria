import { fingerprint } from '../hash.js'
import { git } from './git.js'
import { files, checkpoint } from './files.js'
import { toolchain } from './toolchain.js'
import type { WorkspaceContext, WorkspacePlugin } from './contract.js'

type Request = Omit<WorkspaceContext, 'field'> & { task: string | null; busy: boolean; active: () => Promise<boolean> }
export function workspaceRegistry(plugins: WorkspacePlugin[]) {
  const actions = new Map<string, WorkspacePlugin['actions'][string]>()
  const ids = new Set<string>()
  for (const plugin of plugins) {
    if (ids.has(plugin.id)) throw Error('DUPLICATE_PLUGIN')
    ids.add(plugin.id)
    for (const [name, operation] of Object.entries(plugin.actions)) {
      if (actions.has(name)) throw Error('DUPLICATE_ACTION')
      actions.set(name, operation)
    }
  }
  return async ({ task, busy, active, ...request }: Request) => {
    const { project, input, scope, version } = request
    const operation = typeof input.action === 'string' && actions.get(input.action)
    if (!operation) throw Error('INVALID_MESSAGE')
    const context = { ...request, field: (key: string) => (typeof input[key] === 'string' ? String(input[key]) : '') }
    if (operation.guard === 'inspect') return operation.run(context)
    if (operation.guard === 'configure') {
      if (input.confirm !== true || (await active())) throw Error('TASK_ACTIVE')
      return operation.run(context)
    }
    if (!task || task !== input.taskId || busy || (await active())) throw Error('TASK_ACTIVE')
    const changes = await project.checkpoint(scope.conversationId, version, task)
    const digest = fingerprint([scope, version, task, changes])
    if (operation.guard === 'change' && (!changes.length || input.digest !== digest || input.confirm !== true))
      throw Error('STALE_REVISION')
    const commit = await project.committed(scope.conversationId, version, task, digest)
    return operation.run({ ...context, task, changes, digest, commit })
  }
}
export const dispatchWorkspace = workspaceRegistry([files, git, checkpoint, toolchain])
