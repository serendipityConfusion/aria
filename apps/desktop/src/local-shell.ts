import type { ShellSettings } from '@aria/contracts'
import { scratchPreview } from '@aria/assistant-core/platform/project'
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
const defaults: ShellSettings = { path: 'brew', timeout: 90, env: {} }
export function settings(input: unknown): ShellSettings {
  const v = input as ShellSettings
  if (
    !v ||
    !Number.isInteger(v.timeout) ||
    v.timeout < 5 ||
    v.timeout > 600 ||
    !['brew', 'system'].includes(v.path) ||
    !v.env ||
    typeof v.env !== 'object' ||
    Array.isArray(v.env)
  )
    throw Error('INVALID_INPUT')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(v.env)) {
    if (
      !['CI', 'NODE_ENV', 'PYTHONUTF8', 'NO_COLOR', 'RUST_BACKTRACE', 'TZ', 'LANG'].includes(key) ||
      typeof value !== 'string' ||
      !/^[A-Za-z0-9_+./:-]{1,64}$/.test(value)
    )
      throw Error('INVALID_INPUT')
    env[key] = value
  }
  if (
    v.managed !== undefined &&
    (!Array.isArray(v.managed) ||
      v.managed.length > 7 ||
      v.managed.some(
        (id) =>
          typeof id !== 'string' ||
          !/^(?:nvm|pyenv|java|maven|gradle|rustup|corepack)\/[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]{0,119}$/.test(id),
      ) ||
      new Set(v.managed.map((s) => s.split('/')[0])).size !== v.managed.length)
  )
    throw Error('INVALID_INPUT')
  return {
    timeout: v.timeout,
    path: v.path,
    env,
    ...(v.managed?.length && { managed: v.managed }),
    ...(v.build === true && { build: true }),
    ...(v.gradle === true && { gradle: true }),
  }
}
function shellPlugin(assistant: string, config: ShellSettings = defaults): InstalledPlugin {
  const tools = (Object.keys(modes) as ShellPolicy['mode'][]).map((mode): InstalledPlugin['tools'][number] => {
    const id = 'shell.' + mode
    return {
      id,
      permission: id,
      description: id + ' · Bash · ' + modes[mode],
      permissionReason: '核对完整命令、输入和访问范围后选择授权期限。',
      target: 'server',
      effect: 'read',
      egress: mode === 'network' ? { kind: 'third_party', hosts: [] } : { kind: 'none' },
      longRunning: false,
      inputSchema,
      outputSchema,
      implementation: {
        kind: 'shell',
        command:
          mode === 'scratch' || mode === 'read'
            ? { mode, timeoutMs: config.timeout * 1000, settings: config }
            : { mode, timeoutMs: 20000 },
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
  private configs = new Map<string, ShellSettings>()
  configure(id: string, value: unknown) {
    const config = settings(value)
    this.configs.set(id, config)
    this.builtins.set(id, shellPlugin(id, config))
    return config
  }
  config(id: string) {
    return this.configs.get(id) ?? defaults
  }
  private active = new Map<
    string,
    ShellOutput & { taskId: string; callId: string; timeoutMs: number; mode: ShellPolicy['mode'] }
  >()
  jobs(assistant: string) {
    return [...this.active].flatMap(([key, { stdout: _, stderr: __, ...job }]) =>
      key.startsWith(assistant + '/') ? [{ conversationId: key.slice(assistant.length + 1), ...job }] : [],
    )
  }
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
      mode: policy.mode,
      timeoutMs: policy.timeoutMs,
      stdout: '',
      stderr: '',
      elapsedMs: 0,
    }
    if (key) this.active.set(key, state)
    try {
      const result = JSON.parse(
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
      if (result.preview) {
        if (policy.mode === 'scratch' && result.exitCode === 0)
          Object.defineProperty(result, scratchPreview, { value: result.preview })
        delete result.preview
      }
      return result
    } finally {
      if (key && this.active.get(key) === state) this.active.delete(key)
    }
  }
}
