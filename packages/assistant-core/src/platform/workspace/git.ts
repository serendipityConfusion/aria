import { inspect, type CheckedContext, type WorkspacePlugin } from './contract.js'

function publish(action: 'commit' | 'push', { project, directory, changes, field }: CheckedContext) {
  return async () =>
    JSON.parse(
      await project.bridge({
        kind: 'workspace',
        action,
        directory,
        changes,
        head: field('head'),
        branch: field('branch'),
        message: field('message'),
        remote: field('remote'),
      }),
    )
}
export const git: WorkspacePlugin = {
  id: 'git',
  actions: {
    git: inspect('git'),
    diff: inspect('diff'),
    commit: {
      guard: 'change',
      async run(c) {
        const result = await publish('commit', c)()
        await c.project.add(c.scope.conversationId, c.version, c.task, '', {
          kind: 'commit',
          digest: c.digest,
          head: result.head,
          branch: c.field('branch'),
        })
        return result
      },
    },
    push: {
      guard: 'change',
      run(c) {
        if (!c.commit || c.commit.head !== c.field('head') || c.commit.branch !== c.field('branch'))
          throw Error('STALE_REVISION')
        return publish('push', c)
      },
    },
  },
}
