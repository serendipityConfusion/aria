import type { DirectoryTarget, ScratchChange } from '@aria/contracts'
import type { ProjectLog } from '../project.js'
import type { Scope } from '../scope.js'

export type WorkspaceContext = {
  project: ProjectLog
  scope: Scope
  version: number
  directory: DirectoryTarget
  recipient: string
  input: Record<string, unknown>
  field: (name: string) => string
}
export type CheckedContext = WorkspaceContext & {
  task: string
  changes: ScratchChange[]
  digest: string
  commit: Awaited<ReturnType<ProjectLog['committed']>>
}
type Operation =
  | { guard: 'inspect' | 'configure'; run: (c: WorkspaceContext) => unknown }
  | { guard: 'checkpoint' | 'change'; run: (c: CheckedContext) => unknown }
export type WorkspacePlugin = { id: string; actions: Record<string, Operation> }

// Read operations run outside the queue transaction against the pinned directory.
export function inspect(action: 'git' | 'diff' | 'list' | 'read' | 'search'): Operation {
  return {
    guard: 'inspect',
    run:
      ({ project, directory, field }) =>
      async () =>
        JSON.parse(
          await project.bridge({
            kind: 'workspace',
            action,
            directory,
            path: field('path'),
            after: field('after'),
          }),
        ),
  }
}
