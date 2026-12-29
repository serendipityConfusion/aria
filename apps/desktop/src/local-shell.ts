import { createHash } from 'node:crypto'
import type { ProjectBridge, ShellPolicy, ShellOutput } from '@aria/assistant-core/platform/project'
import type { InstalledPlugin } from '@aria/assistant-core/manifest'
import type { PluginRunner } from '@aria/assistant-core/contracts/tools'
import { runPluginTool } from './plugin-tools.js'

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['command', 'stdin'],
  properties: {
    command: {
      type: 'string',
      minLength: 1,
      maxLength: 8192,
      pattern: '^(?![\\s\\S]*[\\u0000\\u202a-\\u202e\\u2066-\\u2069])[\\s\\S]*\\S',
      description: '完整 Bash 命令，可使用管道。用户数据通过 stdin 传递。',
    },
    stdin: { type: 'string', description: '标准输入，不需要时填空字符串' },
  },
}
const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['stdout', 'stderr', 'exitCode', 'truncated'],
  properties: {
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    exitCode: { type: 'integer' },
    truncated: { type: 'boolean' },
    timedOut: { type: 'boolean' },
    reused: { type: 'boolean' },
  },
}
const modes: Record<ShellPolicy['mode'], string> = {
  isolated: '空目录，离线，只读。适合处理标准输入、查询帮助和版本。',
  read: '只读访问当前授权目录的临时副本，离线。',
  scratch: '读写当前授权目录的临时副本，离线，同任务短时复用，查看 reused 判断是否沿用。',
  network: '空目录，允许对外 TCP 连接。仅在用户明确要求联网且未选择目录时使用。',
}
function shellPlugin(assistant: string): InstalledPlugin {
  const tools = (Object.keys(modes) as ShellPolicy['mode'][]).map((mode): InstalledPlugin['tools'][number] => {
    const id = 'shell.' + mode
    return {
      id,
      permission: id,
      description: id + ' · Bash · ' + modes[mode],
      permissionReason: '核对完整命令、输入和访问范围后仅运行一次。',
      target: 'server',
      effect: 'read',
      egress: mode === 'network' ? { kind: 'third_party', hosts: [] } : { kind: 'none' },
      longRunning: false,
      inputSchema,
      outputSchema,
      implementation: {
        kind: 'shell',
        command: { mode, timeoutMs: mode === 'scratch' || mode === 'read' ? 90000 : 20000 },
      },
    }
  })
  const ids = tools.map((t) => t.id)
  const skills = [
    {
      id: 'shell.run',
      name: '本机 Shell',
      description: '在本机沙箱中运行命令或管道',
      instructions:
        '选择权限最小的 Shell 工具。优先使用 isolated，读取项目用 read，临时写入用 scratch。同任务 scratch 可复用临时文件，每条命令从副本根目录开始。修改不会自动保存。',
      examples: [],
      keywords: [],
      toolIds: ids,
    },
  ]
  return {
    id: 'shell',
    version: '1.0.0',
    digest: createHash('sha256')
      .update(JSON.stringify([assistant, tools, skills]))
      .digest('hex'),
    tools,
    skills,
    exports: ids,
    shell: true,
  }
}
export class LocalShell {
  private readonly builtins = new Map(['main', 'life'].map((id) => [id, shellPlugin(id)]))
  private active = new Map<
    string,
    ShellOutput & { taskId: string; callId: string; timeoutMs: number; mode: ShellPolicy['mode'] }
  >()
  progress(assistant: string, id: string) {
    return this.active.get(assistant + '/' + id) ?? null
  }
  constructor(private bridge: ProjectBridge) {}
  plugins(assistant: string) {
    const plugin = this.builtins.get(assistant)
    return plugin ? [plugin] : []
  }
  run: PluginRunner = async (impl, params, signal, files) => {
    if (impl.kind !== 'shell') return runPluginTool(impl, params, signal, files)
    const { command, stdin } = params
    const { directory, command: policy } = impl
    if (
      typeof command !== 'string' ||
      !command.trim() ||
      command.includes('\0') ||
      typeof stdin !== 'string' ||
      !!directory !== ['read', 'scratch'].includes(policy.mode)
    )
      throw Error('INVALID_INPUT')
    const run = impl.execution
    const key = run && run.assistantId + '/' + run.conversationId
    const state = {
      taskId: run?.taskId ?? '',
      callId: run?.callId ?? '',
      ...policy,
      stdout: '',
      stderr: '',
      elapsedMs: 0,
    }
    if (key) this.active.set(key, state)
    try {
      return JSON.parse(
        await this.bridge(
          {
            kind: 'localShell',
            ...policy,
            command,
            stdin,
            ...(run && policy.mode === 'scratch' ? { session: run.session } : {}),
            ...(directory ? { directory } : {}),
          },
          signal,
          (output) => Object.assign(state, output),
        ),
      )
    } finally {
      if (key && this.active.get(key) === state) this.active.delete(key)
    }
  }
}
