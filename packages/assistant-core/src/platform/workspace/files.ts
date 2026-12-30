import { tool, string } from './model-tool.js'
import { inspect, type WorkspacePlugin } from './contract.js'

export const files: WorkspacePlugin = {
  id: 'files',
  actions: { list: inspect('list'), search: inspect('search'), read: inspect('read') },
}
export const checkpoint: WorkspacePlugin = {
  id: 'checkpoint',
  actions: {
    checkpoint: {
      guard: 'checkpoint',
      run: ({ digest, changes, commit }) => ({ digest, changes, committed: commit?.head }),
    },
    rollback: {
      guard: 'change',
      run: ({ project, scope, version, task, directory, changes }) =>
        project.rollback(scope.conversationId, version, task, directory, changes),
    },
  },
}

export const patchTool = tool(
  'files.patch',
  '先读文件，再用精确唯一的 oldText 替换为 newText。使用最新版本，保留其余内容。',
  { relativePath: string, oldText: string, newText: { type: 'string' } },
)
