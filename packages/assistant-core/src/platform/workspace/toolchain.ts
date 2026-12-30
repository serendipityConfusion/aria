import { settings as validateEnvironment } from './environment.js'
import { tool, string } from './model-tool.js'
import type { WorkspacePlugin } from './contract.js'
import type { DirectoryTarget } from '@aria/contracts'
import type { ProjectLog } from '../project.js'
export const toolchain: WorkspacePlugin = {
  id: 'toolchain',
  actions: {
    options: {
      guard: 'inspect',
      async run({ project, scope, directory, recipient }) {
        const options = await project.environment(scope.assistantId, directory)
        return { settings: options.settings, instructions: !!options.instructions && options.recipient === recipient }
      },
    },
    reset: {
      guard: 'configure',
      run: ({ project, scope, directory }) => project.environment(scope.assistantId, directory, {}),
    },
    save: {
      guard: 'configure',
      run: ({ project, scope, directory, input, recipient }) =>
        project.environment(scope.assistantId, directory, {
          settings: validateEnvironment(input.settings),
          instructions: input.instructions === true,
          recipient,
        }),
    },
  },
}
export async function runProjectCommand(
  project: ProjectLog,
  assistant: string,
  directory: DirectoryTarget,
  command: string,
  signal: AbortSignal,
) {
  const { settings } = await project.environment(assistant, directory)
  return project.bridge({ kind: 'shell', command, directory, ...(settings && { settings }) }, signal)
}

export const shellTool = tool(
  'project.shell',
  '在授权项目临时副本中运行离线 shell，返回退出码和输出。常用编译和测试命令沿用目录授权，每次只提交一条，如 make test 或 pnpm run build。验证命令必须单独运行，不拼接其他命令、管道或 echo，退出码由宿主提供。副本不保留修改，不含隐藏文件和软链接。',
  { command: { ...string, maxLength: 1000 } },
)
